export const code = `#line 2 "reader.ts"
#include <glib.h>
#include <string.h>

#if defined (HAVE_I386)
# define memory_barrier() __asm__ volatile ("mfence")
#elif defined (HAVE_ARM64)
# define memory_barrier() __asm__ volatile ("dmb ish")
#else
# error "Unsupported architecture"
#endif

#define ITRACE_EVENT_GAP 8

#define ITRACE_EVENT_POSITION_SIZE 8
#define ITRACE_EVENT_HEADER_SIZE 16
#define ITRACE_EVENT_SIZE(payload_size) (ITRACE_EVENT_HEADER_SIZE + (((payload_size) + 7) & ~(gsize) 7))
#define ITRACE_GAP_EVENT_SIZE ITRACE_EVENT_SIZE (8)

#define ITRACE_RECORD_SIZE_SHIFT 48
#define ITRACE_RECORD_SIZE_MASK 0xfff8

typedef struct _ITraceBuffer ITraceBuffer;
typedef struct _ITraceReader ITraceReader;
typedef struct _ITraceReading ITraceReading;
typedef struct _ITraceMerge ITraceMerge;

struct _ITraceBuffer
{
  guint64 tail;
  guint64 reserved0;
  guint64 lost;
  guint64 event_tail;
  guint64 events_waiting;
  guint64 capacity;
  guint64 event_capacity;
  guint32 overrun;
  guint32 reserved1;
  guint64 head;
  guint64 event_head;
  guint64 reserved[6];
  guint8 data[];
};

struct _ITraceReader
{
  guint64 previous_tail;
};

struct _ITraceReading
{
  ITraceBuffer * buffer;
  guint8 * chunk;
  gsize chunk_size;
  const guint8 * records;
  guint64 records_position;
  guint64 event_head;
  guint64 event_tail;
};

struct _ITraceMerge
{
  gsize size;
  guint64 record_end;
  guint64 event_end;
};

static guint64 find_end_of_complete_records (const ITraceReading * reading, guint64 start, guint64 limit);
static void merge_into_chunk (const ITraceReading * reading, guint64 record_start, guint64 record_end, ITraceMerge * merge);
static guint64 skip_ahead (ITraceBuffer * buffer, guint64 resume);
static gsize write_gap_event (guint8 * dst, guint64 skipped);
static gboolean claim_records (ITraceBuffer * buffer, guint64 * head, guint64 end);
static gsize record_size_at (const ITraceReading * reading, guint64 position);
static guint64 load (const guint64 * location);
static void store (guint64 * location, guint64 value);
static guint64 read_ring_u64 (const guint8 * ring, guint64 capacity, guint64 position);
static void copy_from_ring (guint8 * dst, const guint8 * ring, guint64 capacity, guint64 position, gsize size);

gsize
itrace_buffer_read (ITraceBuffer * buffer,
                    guint8 * chunk,
                    gsize chunk_size,
                    guint8 * records,
                    ITraceReader * reader)
{
  ITraceReading reading;
  reading.buffer = buffer;
  reading.chunk = chunk;
  reading.chunk_size = chunk_size - ITRACE_GAP_EVENT_SIZE;
  reading.records = records;

  guint64 head = load (&buffer->head);
  reading.records_position = head;
  reading.event_head = buffer->event_head;
  reading.event_tail = load (&buffer->event_tail);
  guint64 tail = load (&buffer->tail);

  gsize records_size = MIN (tail - head, chunk_size);
  copy_from_ring (records, buffer->data, buffer->capacity, head, records_size);
  memory_barrier ();

  guint64 copied_end = head + records_size;
  guint64 start = MIN (load (&buffer->head), copied_end);
  guint64 end = find_end_of_complete_records (&reading, start, copied_end);

  ITraceMerge merge;
  merge_into_chunk (&reading, start, end, &merge);

  gboolean overtaken = start != head;
  guint64 claimed = start;
  while (claimed < merge.record_end && !claim_records (buffer, &claimed, merge.record_end))
  {
    overtaken = TRUE;
    merge_into_chunk (&reading, MIN (claimed, merge.record_end), merge.record_end, &merge);
  }

  store (&buffer->event_head, merge.event_end);

  if (overtaken)
  {
    guint64 skipped = skip_ahead (buffer, reader->previous_tail);
    if (skipped != 0)
      merge.size += write_gap_event (chunk + merge.size, skipped);
  }

  reader->previous_tail = tail;

  return merge.size;
}

static guint64
find_end_of_complete_records (const ITraceReading * reading,
                              guint64 start,
                              guint64 limit)
{
  guint64 position = start;

  while (position != limit)
  {
    gsize size = record_size_at (reading, position);
    if (position + size > limit)
      break;
    position += size;
  }

  return position;
}

static void
merge_into_chunk (const ITraceReading * reading,
                  guint64 record_start,
                  guint64 record_end,
                  ITraceMerge * merge)
{
  const ITraceBuffer * buffer = reading->buffer;
  const guint8 * events = buffer->data + buffer->capacity;
  guint64 event_capacity = buffer->event_capacity;
  gsize size = 0;
  guint64 record = record_start;
  guint64 event = reading->event_head;

  while (TRUE)
  {
    if (event != reading->event_tail && read_ring_u64 (events, event_capacity, event) <= record)
    {
      guint32 payload_size = read_ring_u64 (events, event_capacity, event + ITRACE_EVENT_POSITION_SIZE + 8) >> 32;
      gsize event_size = ITRACE_EVENT_SIZE (payload_size);
      if (size + event_size > reading->chunk_size)
        break;
      copy_from_ring (reading->chunk + size, events, event_capacity, event + ITRACE_EVENT_POSITION_SIZE, event_size);
      size += event_size;
      event += ITRACE_EVENT_POSITION_SIZE + event_size;
      continue;
    }

    if (record == record_end)
      break;

    gsize record_size = record_size_at (reading, record);
    if (size + record_size > reading->chunk_size)
      break;
    memcpy (reading->chunk + size, reading->records + (record - reading->records_position), record_size);
    size += record_size;
    record += record_size;
  }

  merge->size = size;
  merge->record_end = record;
  merge->event_end = event;
}

static guint64
skip_ahead (ITraceBuffer * buffer,
            guint64 resume)
{
  guint64 head = load (&buffer->head);

  while (head < resume)
  {
    guint64 skipped_from = head;
    if (claim_records (buffer, &head, resume))
      return resume - skipped_from;
  }

  return 0;
}

static gsize
write_gap_event (guint8 * dst,
                 guint64 skipped)
{
  guint64 sentinel = 0;
  guint32 type = ITRACE_EVENT_GAP;
  guint32 payload_size = sizeof (skipped);

  memcpy (dst, &sentinel, 8);
  memcpy (dst + 8, &type, 4);
  memcpy (dst + 12, &payload_size, 4);
  memcpy (dst + ITRACE_EVENT_HEADER_SIZE, &skipped, 8);

  return ITRACE_GAP_EVENT_SIZE;
}

static gboolean
claim_records (ITraceBuffer * buffer,
               guint64 * head,
               guint64 end)
{
  return __atomic_compare_exchange_n (&buffer->head, head, end, FALSE, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
}

static gsize
record_size_at (const ITraceReading * reading,
                guint64 position)
{
  guint64 header;
  memcpy (&header, reading->records + (position - reading->records_position), 8);
  return (header >> ITRACE_RECORD_SIZE_SHIFT) & ITRACE_RECORD_SIZE_MASK;
}

static guint64
load (const guint64 * location)
{
  guint64 value = *(volatile const guint64 *) location;
  memory_barrier ();
  return value;
}

static void
store (guint64 * location,
       guint64 value)
{
  memory_barrier ();
  *(volatile guint64 *) location = value;
}

static guint64
read_ring_u64 (const guint8 * ring,
               guint64 capacity,
               guint64 position)
{
  guint64 value;
  memcpy (&value, ring + position % capacity, 8);
  return value;
}

static void
copy_from_ring (guint8 * dst,
                const guint8 * ring,
                guint64 capacity,
                guint64 position,
                gsize size)
{
  guint64 offset = position % capacity;
  gsize first_part = MIN (size, capacity - offset);

  memcpy (dst, ring + offset, first_part);
  memcpy (dst + first_part, ring, size - first_part);
}
`;
