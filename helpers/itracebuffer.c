#include <stdatomic.h>
#include <stdint.h>

#define ITRACE_RECORD_SIZE_SHIFT 48
#define ITRACE_RECORD_SIZE_MASK 0xfff8
#define ITRACE_WAIT_PATIENCE 0x800000000

typedef struct _ITraceBuffer ITraceBuffer;
typedef enum _ITraceOverrun ITraceOverrun;

enum _ITraceOverrun
{
  ITRACE_OVERRUN_DROP_NEWEST,
  ITRACE_OVERRUN_DROP_OLDEST,
  ITRACE_OVERRUN_WAIT,
};

struct _ITraceBuffer
{
  _Atomic uint64_t tail;
  uint64_t reserved0;
  uint64_t lost;
  uint64_t event_tail;
  uint64_t events_waiting;
  uint64_t capacity;
  uint64_t event_capacity;
  uint32_t overrun;
  uint32_t reserved1;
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
  uint64_t head = atomic_load_explicit (&self->head, memory_order_acquire);
  const uint64_t capacity = self->capacity;
  const uint64_t new_tail = tail + size;

  switch (self->overrun)
  {
    case ITRACE_OVERRUN_DROP_NEWEST:
    {
      if (new_tail - head > capacity)
      {
        self->lost++;
        return;
      }

      break;
    }
    case ITRACE_OVERRUN_DROP_OLDEST:
    {
      uint64_t claimed = head;
      uint64_t end;
      uint64_t num_discarded;

      do
      {
        end = claimed;
        num_discarded = 0;

        while (new_tail - end > capacity)
        {
          uint64_t header = *(const uint64_t *) (self->data + end % capacity);
          end += (header >> ITRACE_RECORD_SIZE_SHIFT) & ITRACE_RECORD_SIZE_MASK;
          num_discarded++;
        }
      }
      while (num_discarded != 0 && !atomic_compare_exchange_weak (&self->head, &claimed, end));

      if (num_discarded != 0)
      {
        self->lost += num_discarded;
        atomic_thread_fence (memory_order_seq_cst);
      }

      break;
    }
    case ITRACE_OVERRUN_WAIT:
    {
      uint64_t patience = ITRACE_WAIT_PATIENCE;

      while (new_tail - head > capacity)
      {
        head = atomic_load_explicit (&self->head, memory_order_acquire);

        if (--patience == 0)
        {
          self->overrun = ITRACE_OVERRUN_DROP_NEWEST;
          self->lost++;
          return;
        }
      }

      break;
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
