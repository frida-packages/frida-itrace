#include <stdatomic.h>
#include <stdint.h>

#define ITRACE_RECORD_SIZE_SHIFT 48
#define ITRACE_RECORD_SIZE_MASK 0xfff8

typedef struct _ITraceBuffer ITraceBuffer;
typedef enum _ITraceOverrun ITraceOverrun;

enum _ITraceOverrun
{
  ITRACE_OVERRUN_DROP_NEWEST,
  ITRACE_OVERRUN_DROP_OLDEST,
};

struct _ITraceBuffer
{
  _Atomic uint64_t tail;
  _Atomic uint64_t oldest;
  uint64_t lost;
  uint64_t event_tail;
  uint64_t events_waiting;
  uint64_t capacity;
  uint64_t event_capacity;
  uint32_t overrun;
  uint32_t reserved0;
  _Atomic uint64_t head;
  uint64_t event_head;
  uint64_t reserved[6];
  uint8_t data[];
};

static void itrace_memcpy (void * dst, const void * src, size_t n);

void
itrace_buffer_write (ITraceBuffer * self,
                     const void * data,
                     size_t size)
{
  const uint64_t tail = atomic_load_explicit (&self->tail, memory_order_relaxed);
  const uint64_t head = atomic_load_explicit (&self->head, memory_order_acquire);
  const uint64_t capacity = self->capacity;
  const uint64_t new_tail = tail + size;

  if (self->overrun == ITRACE_OVERRUN_DROP_NEWEST)
  {
    if (new_tail - head > capacity)
    {
      self->lost++;
      return;
    }
  }
  else
  {
    uint64_t oldest = atomic_load_explicit (&self->oldest, memory_order_relaxed);
    uint64_t base = (oldest > head) ? oldest : head;
    uint64_t num_discarded = 0;

    while (new_tail - base > capacity)
    {
      uint64_t header = *(const uint64_t *) (self->data + base % capacity);
      base += (header >> ITRACE_RECORD_SIZE_SHIFT) & ITRACE_RECORD_SIZE_MASK;
      num_discarded++;
    }

    if (num_discarded != 0)
    {
      self->lost += num_discarded;
      atomic_store_explicit (&self->oldest, base, memory_order_relaxed);
      atomic_thread_fence (memory_order_seq_cst);
    }
  }

  const uint64_t offset = tail % capacity;
  const uint64_t first_part = (size < capacity - offset) ? size : capacity - offset;
  itrace_memcpy (self->data + offset, data, first_part);
  itrace_memcpy (self->data, (const uint8_t *) data + first_part, size - first_part);

  atomic_store_explicit (&self->tail, new_tail, memory_order_release);
}

static void
itrace_memcpy (void * dst,
               const void * src,
               size_t n)
{
  uint64_t * d = dst;
  const uint64_t * s = src;
  for (size_t i = 0; i != n / sizeof (uint64_t); i++)
    d[i] = s[i];
}
