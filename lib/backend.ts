export const code = `#line 2 "backend.ts"
#include <string.h>
#include <gum/gummemory.h>
#include <gum/gummodulemap.h>
#include <gum/gumstalker.h>

#if defined (HAVE_I386) && GLIB_SIZEOF_VOID_P == 8

# define RED_ZONE_SIZE 128

# define SESSION_BASE_REG X86_REG_R15
# define SESSION_BASE_GUM_REG GUM_X86_R15

typedef GumX86Writer ITraceWriter;

/* x86_64 TSO makes a compiler barrier sufficient */
# define memory_barrier() __asm__ volatile ("")

#elif defined (HAVE_ARM64)

# define RED_ZONE_SIZE 128

# define SESSION_BASE_REG ARM64_REG_X28

typedef GumArm64Writer ITraceWriter;

# define memory_barrier() __asm__ volatile ("dmb ish")

#else
# error "Unsupported architecture"
#endif

#define ITRACE_EVENT_COMPILE 1
#define ITRACE_EVENT_START   2
#define ITRACE_EVENT_END     3
#define ITRACE_EVENT_PANIC   4
#define ITRACE_EVENT_SAMPLE  5
#define ITRACE_EVENT_PATCH   6
#define ITRACE_EVENT_SCOPE   7

#define ITRACE_EVENT_POSITION_SIZE 8
#define ITRACE_EVENT_HEADER_SIZE 16
#define ITRACE_EVENT_SIZE(payload_size) (ITRACE_EVENT_HEADER_SIZE + (((payload_size) + 7) & ~(gsize) 7))

#define ITRACE_RECORD_SIZE_SHIFT 48
#define ITRACE_RECORD_SIZE_MASK 0xfff8
#define ITRACE_WAIT_PATIENCE 0x800000000
#define ITRACE_BLOCK_ADDRESS_MASK (((guint64) 1 << ITRACE_RECORD_SIZE_SHIFT) - 1)

#define ITRACE_RECORD_KIND_SAMPLE 1
#define ITRACE_RECORD_KIND_PATCH  2

#define ITRACE_SAMPLE_HEADER_SIZE 24
#define ITRACE_SAMPLE_MAX_SIZE 4096
#define ITRACE_SAMPLE_MAX_CONDITIONS 4

#if defined (HAVE_I386)
# define ITRACE_FIRST_GPR_INDEX 1
# define ITRACE_GPR_COUNT 16
#else
# define ITRACE_FIRST_GPR_INDEX 1
# define ITRACE_GPR_COUNT 33
#endif

#define ITRACE_SPILL_SLOT_COUNT 9
#define ITRACE_LOG_BUF_CAPACITY 2048

typedef enum _ITraceState ITraceState;
typedef enum _ITraceRegisters ITraceRegisters;
typedef enum _ITraceTerminator ITraceTerminator;
typedef struct _ITraceRegion ITraceRegion;
typedef struct _ITraceSession ITraceSession;
typedef struct _ITraceBuffer ITraceBuffer;
typedef struct _ITraceBlockWrite ITraceBlockWrite;
typedef struct _ITraceBlockSummary ITraceBlockSummary;
typedef enum _ITraceOverrun ITraceOverrun;
typedef struct _ITraceProbe ITraceProbe;
typedef enum _ITraceProbeKind ITraceProbeKind;
typedef enum _ITraceProbeSite ITraceProbeSite;
typedef enum _ITraceSampleSource ITraceSampleSource;
typedef enum _ITraceSampleRead ITraceSampleRead;
typedef enum _ITraceSampleStatus ITraceSampleStatus;
typedef enum _ITraceSampleLength ITraceSampleLength;
typedef struct _ITraceSampleCondition ITraceSampleCondition;
typedef enum _ITracePatchKind ITracePatchKind;
typedef enum _ITraceBranchOutcome ITraceBranchOutcome;
typedef enum _ITraceInstructionFate ITraceInstructionFate;
typedef enum _ITraceScopeSelection ITraceScopeSelection;
typedef void (* ITraceCallout) (GumCpuContext * cpu_context, gpointer user_data);

enum _ITraceState
{
  ITRACE_STATE_CREATED,
  ITRACE_STATE_STARTED,
  ITRACE_STATE_ENDED,
};

enum _ITraceRegisters
{
  ITRACE_REGISTERS_ALL,
  ITRACE_REGISTERS_SYSCALLS,
};

enum _ITraceTerminator
{
  ITRACE_TERMINATOR_OTHER,
  ITRACE_TERMINATOR_CALL,
  ITRACE_TERMINATOR_RETURN,
  ITRACE_TERMINATOR_JUMP,
};

enum _ITraceOverrun
{
  ITRACE_OVERRUN_DROP_NEWEST,
  ITRACE_OVERRUN_DROP_OLDEST,
  ITRACE_OVERRUN_WAIT,
};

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

struct _ITraceRegion
{
  ITraceBuffer * buffer;
  gsize size;
  GMutex event_lock;
  GArray * event_buf;
  GArray * waiting_events;
};

struct _ITraceBlockWrite
{
  guint32 block_offset;
  guint32 reg_index;
};

struct _ITraceBlockSummary
{
  guint32 block_size;
  guint32 record_size;
  guint32 compiled_size;
  guint16 terminator;
  guint8 in_scope;
  guint8 contains_syscall;
  guint32 num_writes;
  guint32 reserved;
  ITraceBlockWrite writes[];
};

enum _ITraceProbeKind
{
  ITRACE_PROBE_REGISTER_SAMPLE,
  ITRACE_PROBE_MEMORY_SAMPLE,
  ITRACE_PROBE_PATCH,
};

enum _ITraceProbeSite
{
  ITRACE_SITE_ADDRESS,
  ITRACE_SITE_SYSCALLS,
};

enum _ITracePatchKind
{
  ITRACE_PATCH_SET_REGISTER = 1,
  ITRACE_PATCH_SKIP,
  ITRACE_PATCH_BRANCH,
  ITRACE_PATCH_CALLOUT,
};

enum _ITraceBranchOutcome
{
  ITRACE_BRANCH_NOT_TAKEN,
  ITRACE_BRANCH_TAKEN,
};

enum _ITraceInstructionFate
{
  ITRACE_INSTRUCTION_KEPT,
  ITRACE_INSTRUCTION_SKIPPED,
  ITRACE_INSTRUCTION_REDIRECTED,
};

enum _ITraceScopeSelection
{
  ITRACE_SCOPE_INCLUDE,
  ITRACE_SCOPE_EXCLUDE,
};

enum _ITraceSampleSource
{
  ITRACE_SAMPLE_SOURCE_DIRECT,
  ITRACE_SAMPLE_SOURCE_INDIRECT,
};

enum _ITraceSampleRead
{
  ITRACE_SAMPLE_READ_BYTES,
  ITRACE_SAMPLE_READ_CSTRING,
};

enum _ITraceSampleLength
{
  ITRACE_SAMPLE_LENGTH_FIXED,
  ITRACE_SAMPLE_LENGTH_FROM_REGISTER,
};

enum _ITraceSampleStatus
{
  ITRACE_SAMPLE_COMPLETE,
  ITRACE_SAMPLE_TRUNCATED,
  ITRACE_SAMPLE_FAULT,
  ITRACE_SAMPLE_POINTER_FAULT,
};

struct _ITraceSampleCondition
{
  guint32 reg_index;
  guint32 reserved;
  guint64 value;
};

struct _ITraceProbe
{
  GumAddress address;
  ITraceProbeSite site;
  guint32 id;
  ITraceProbeKind kind;
  ITraceSession * session;
  guint32 reg_index;
  guint32 size;
  gint64 offset;
  ITraceSampleSource source;
  ITraceSampleRead read;
  ITraceSampleLength length;
  guint32 length_reg_index;
  guint32 length_scale;
  guint32 num_conditions;
  ITraceSampleCondition conditions[ITRACE_SAMPLE_MAX_CONDITIONS];
  ITracePatchKind patch;
  guint64 value;
  ITraceBranchOutcome outcome;
  ITraceCallout callout;
  gpointer callout_data;
  guint64 sampled_registers;
  guint32 log_offset;
  guint32 first_reg;
  guint32 num_regs;
};

struct _ITraceSession
{
  ITraceBuffer * buffer;
  guint64 pending_size;
  guint64 saved_regs[2];
  guint64 saved_base;
  guint64 spill[ITRACE_SPILL_SLOT_COUNT];
  guint64 log_buf[ITRACE_LOG_BUF_CAPACITY];
  ITraceState state;
  ITraceRegion * region;
  GumAddress end_address;
  ITraceRegisters registers;
  GumModuleMap * modules;
  GMutex probe_lock;
  GArray * probes;
  guint32 next_probe_id;
  GHashTable * blocks;
  GHashTable * syscall_blocks;
  GumAddress stack_base;
  GumAddress stack_top;
  ITraceScopeSelection scope_selection;
  GArray * scope_ranges;
};

extern void on_end (ITraceSession * session);
extern int munmap (void * address, gsize size);
gpointer itrace_write_impl;

static GumStalkerRestoreResult judge_cached_block (ITraceSession * session, const GumStalkerCachedBlock * block,
    const GumStalkerCachedBlock * requested_block);
static guint initial_log_buf_offset (gboolean records_all_registers);
static gboolean is_in_scope (ITraceSession * session, GumAddress address);
static void on_first_block_hit (GumCpuContext * cpu_context, gpointer user_data);
static void on_end_instruction_hit (GumCpuContext * cpu_context, gpointer user_data);
static void put_return_address (GumStalkerIterator * iterator, ITraceWriter * cw, GArray * writes);
static void collect_probes (ITraceSession * session, GumAddress address, gboolean at_syscall, GArray * probes);
static ITraceInstructionFate put_patches (GumStalkerIterator * iterator, ITraceSession * session, GArray * probes,
    guint32 block_offset, guint * log_buf_offset, GArray * writes);
static void on_patch_hit (GumCpuContext * cpu_context, gpointer user_data);
static void put_memory_samples (GumStalkerIterator * iterator, ITraceWriter * cw, ITraceSession * session, GArray * probes);
static void on_memory_sample_hit (GumCpuContext * cpu_context, gpointer user_data);
static void put_register_samples (GumStalkerIterator * iterator, ITraceWriter * cw, ITraceSession * session, GArray * probes,
    guint32 block_offset, guint * log_buf_offset, GArray * writes);
static gsize sample_size (const ITraceProbe * probe, const guint64 * regs);
static gsize read_sample_data (const ITraceSession * session, GumAddress sp, GumAddress address, gsize size, ITraceSampleRead read,
    guint8 * data, ITraceSampleStatus * status);
static gsize read_memory (const ITraceSession * session, GumAddress sp, GumAddress address, gsize size, guint8 * buffer);
static void free_probe (ITraceProbe * probe);
static gboolean is_syscall (const cs_insn * insn);
static void put_syscall_inputs (GumStalkerIterator * iterator, ITraceWriter * cw, ITraceSession * session, guint32 block_offset,
    guint * log_buf_offset, GArray * writes);
static gboolean enters_or_leaves_function (csh capstone, const cs_insn * insn);
static void put_stack_pointer (GumStalkerIterator * iterator, ITraceWriter * cw, ITraceSession * session, guint32 block_offset,
    guint * log_buf_offset, GArray * writes);
static void collect_registers_written (csh capstone, const cs_insn * insn, cs_regs regs, uint8_t * num_regs);
static void add_syscall_results (cs_regs regs, uint8_t * num_regs);
static gboolean contains_register (const cs_regs regs, uint8_t num_regs, guint16 reg);
static guint code_offset (ITraceWriter * cw);
static void announce_block (ITraceSession * session, GumAddress compiled_block_address, GumAddress block_address,
    guint32 block_size, gboolean contains_syscall, guint32 record_size, GArray * writes, GumAddress compiled_address,
    guint32 compiled_size, guint16 terminator);
static void save_block_summary (GumStalkerIterator * iterator, guint32 block_size, guint32 record_size, guint32 compiled_size,
    guint16 terminator, gboolean in_scope, gboolean contains_syscall, GArray * writes);
static void remember_block (ITraceSession * session, GumAddress start, GumAddress end, gboolean contains_syscall);
static void emit_compile_event (ITraceSession * session, GumAddress block_address, guint32 block_size, guint32 record_size,
    const ITraceBlockWrite * writes, guint16 num_writes, GumAddress compiled_address, guint32 compiled_size, guint16 terminator);
static gboolean has_probes_within (ITraceSession * session, GumAddress start, GumAddress end, gboolean contains_syscall);
static gboolean ends_block (csh capstone, const cs_insn * insn);
static ITraceTerminator classify_terminator (csh capstone, const cs_insn * insn);
static GumAddress branch_target (const cs_insn * insn);

#if defined (HAVE_I386)

static void put_conditional_sample (GumStalkerIterator * iterator, GumX86Writer * cw, ITraceProbe * site);
static GumX86Reg pick_scratch_register (const ITraceProbe * site);
static gboolean condition_uses_register (const ITraceProbe * site, GumX86Reg reg);
static GumX86Reg register_from_index (guint32 index);
static x86_reg capstone_register_from_index (guint32 index);
static x86_reg register_to_full_size_register (x86_reg reg);
static void put_register_writes (GumStalkerIterator * iterator, GumX86Writer * cw, ITraceSession * session, const uint16_t * regs,
    uint8_t num_regs, guint32 block_offset, guint * log_buf_offset, GArray * writes);

#elif defined (HAVE_ARM64)

static void put_conditional_sample (GumStalkerIterator * iterator, GumArm64Writer * cw, ITraceProbe * site);
static arm64_reg pick_scratch_register (const ITraceProbe * site);
static gboolean condition_uses_register (const ITraceProbe * site, arm64_reg reg);
static arm64_reg register_from_index (guint32 index);
static arm64_reg capstone_register_from_index (guint32 index);
static arm64_reg register_to_full_size_register (arm64_reg reg);
static void put_register_writes (GumStalkerIterator * iterator, GumArm64Writer * cw, ITraceSession * session, const uint16_t * regs,
    uint8_t num_regs, guint32 block_offset, guint * log_buf_offset, GArray * writes);
static void emit_log_buf_store (GumArm64Writer * cw, arm64_reg source_reg, gsize size, arm64_reg session_reg, gsize offset);

#endif

static guint8 * begin_event (ITraceSession * session, guint32 type, gsize payload_size);
static void end_event (ITraceSession * session);
static void emit_event (ITraceSession * session, guint32 type, const guint8 * payload, gsize payload_size);
static void write_reg_spec (guint8 ** p, const gchar * name, guint8 reg_size);
#if defined (HAVE_ARM64)
static void format_reg_name (gchar * name, gchar prefix, guint index);
#endif
static void flush_waiting_events (ITraceRegion * region);
static gboolean write_event (ITraceBuffer * buffer, const guint8 * event, gsize size);
static void write_record (ITraceBuffer * buffer, const guint8 * record, gsize size);
static void discard_oldest_records (ITraceBuffer * buffer, guint64 head, guint64 new_tail);
static gboolean claim_records (ITraceBuffer * buffer, guint64 * head, guint64 end);
static gboolean wait_for_room (ITraceBuffer * buffer, guint64 head, guint64 new_tail);
static void copy_into_ring (guint8 * ring, guint64 capacity, guint64 position, const guint8 * data, gsize size);

#if defined (HAVE_ARM64)
static void panic (ITraceSession * session, const char * format, ...);
#endif

ITraceRegion *
itrace_region_new (ITraceBuffer * buffer,
                   gsize size)
{
  ITraceRegion * region = g_new0 (ITraceRegion, 1);

  region->buffer = buffer;
  region->size = size;
  g_mutex_init (&region->event_lock);
  region->event_buf = g_array_new (FALSE, FALSE, 1);
  region->waiting_events = g_array_new (FALSE, FALSE, 1);

  return region;
}

void
itrace_region_free (ITraceRegion * region)
{
  g_array_free (region->waiting_events, TRUE);
  g_array_free (region->event_buf, TRUE);
  g_mutex_clear (&region->event_lock);
  munmap (region->buffer, region->size);
  g_free (region);
}

ITraceSession *
itrace_session_new (ITraceRegion * region,
                    GumAddress end_address,
                    ITraceRegisters registers)
{
  ITraceSession * session = g_new0 (ITraceSession, 1);

  session->buffer = region->buffer;
  session->state = ITRACE_STATE_CREATED;
  session->region = region;
  session->end_address = end_address;
  session->registers = registers;
  session->modules = gum_module_map_new ();
  g_mutex_init (&session->probe_lock);
  session->probes = g_array_new (FALSE, FALSE, sizeof (ITraceProbe));
  session->next_probe_id = 1;
  session->blocks = g_hash_table_new_full (NULL, NULL, NULL, NULL);
  session->syscall_blocks = g_hash_table_new_full (NULL, NULL, NULL, NULL);
  session->scope_selection = ITRACE_SCOPE_EXCLUDE;
  session->scope_ranges = g_array_new (FALSE, FALSE, sizeof (GumMemoryRange));

  return session;
}

void
itrace_session_free (ITraceSession * session)
{
  g_array_free (session->scope_ranges, TRUE);
  g_hash_table_unref (session->syscall_blocks);
  g_hash_table_unref (session->blocks);
  g_array_free (session->probes, TRUE);
  g_mutex_clear (&session->probe_lock);
  g_object_unref (session->modules);
  g_free (session);
}

void
itrace_session_set_scope (ITraceSession * session,
                          ITraceScopeSelection selection,
                          guint32 execution,
                          const GumMemoryRange * ranges,
                          guint32 count)
{
  session->scope_selection = selection;
  g_array_append_vals (session->scope_ranges, ranges, count);

  gsize ranges_size = count * sizeof (GumMemoryRange);
  guint8 * p = begin_event (session, ITRACE_EVENT_SCOPE, 12 + ranges_size);

  guint32 selection_value = selection;
  memcpy (p, &selection_value, 4);
  memcpy (p + 4, &execution, 4);
  memcpy (p + 8, &count, 4);
  memcpy (p + 12, ranges, ranges_size);

  end_event (session);
}

void
itrace_session_set_stack (ITraceSession * session,
                          GumAddress base,
                          GumAddress top)
{
  session->stack_base = base;
  session->stack_top = top;
}

guint32
itrace_session_add_register_sample (ITraceSession * session,
                                    GumAddress address,
                                    guint64 sampled_registers)
{
  ITraceProbe probe = {
    .address = address,
    .kind = ITRACE_PROBE_REGISTER_SAMPLE,
    .sampled_registers = sampled_registers,
  };

  g_mutex_lock (&session->probe_lock);
  probe.id = session->next_probe_id++;
  g_array_append_val (session->probes, probe);
  g_mutex_unlock (&session->probe_lock);

  return probe.id;
}

guint32
itrace_session_add_memory_sample (ITraceSession * session,
                                  ITraceProbeSite site,
                                  GumAddress address,
                                  guint32 reg_index,
                                  gint64 offset,
                                  ITraceSampleSource source,
                                  ITraceSampleRead read,
                                  guint32 size,
                                  ITraceSampleLength length,
                                  guint32 length_reg_index,
                                  guint32 length_scale,
                                  const ITraceSampleCondition * conditions,
                                  guint32 num_conditions)
{
  ITraceProbe probe = {
    .address = address,
    .site = site,
    .kind = ITRACE_PROBE_MEMORY_SAMPLE,
    .reg_index = reg_index,
    .size = size,
    .offset = offset,
    .source = source,
    .read = read,
    .length = length,
    .length_reg_index = length_reg_index,
    .length_scale = length_scale,
    .num_conditions = num_conditions,
  };
  gsize conditions_size = num_conditions * sizeof (ITraceSampleCondition);
  memcpy (probe.conditions, conditions, conditions_size);

  g_mutex_lock (&session->probe_lock);
  probe.id = session->next_probe_id++;

  guint8 * p = begin_event (session, ITRACE_EVENT_SAMPLE, 48 + conditions_size);
  memset (p, 0, 48);
  memcpy (p, &address, 8);
  memcpy (p + 8, &probe.id, 4);
  memcpy (p + 12, &reg_index, 4);
  memcpy (p + 16, &offset, 8);
  memcpy (p + 24, &size, 4);
  p[28] = source;
  p[29] = read;
  p[30] = site;
  p[31] = length;
  memcpy (p + 32, &length_reg_index, 4);
  memcpy (p + 36, &length_scale, 4);
  memcpy (p + 40, &num_conditions, 4);
  memcpy (p + 48, conditions, conditions_size);
  end_event (session);

  g_array_append_val (session->probes, probe);
  g_mutex_unlock (&session->probe_lock);

  return probe.id;
}

guint32
itrace_session_add_patch (ITraceSession * session,
                          GumAddress address,
                          ITracePatchKind patch,
                          guint32 reg_index,
                          guint64 value,
                          ITraceBranchOutcome outcome,
                          ITraceCallout callout,
                          gpointer callout_data)
{
  ITraceProbe probe = {
    .address = address,
    .kind = ITRACE_PROBE_PATCH,
    .reg_index = reg_index,
    .patch = patch,
    .value = value,
    .outcome = outcome,
    .callout = callout,
    .callout_data = callout_data,
  };

  g_mutex_lock (&session->probe_lock);
  probe.id = session->next_probe_id++;

  guint8 payload[32] = { 0, };
  guint32 kind_value = patch;
  guint32 outcome_value = outcome;
  memcpy (payload, &address, 8);
  memcpy (payload + 8, &probe.id, 4);
  memcpy (payload + 12, &kind_value, 4);
  memcpy (payload + 16, &value, 8);
  memcpy (payload + 24, &reg_index, 4);
  memcpy (payload + 28, &outcome_value, 4);
  emit_event (session, ITRACE_EVENT_PATCH, payload, sizeof (payload));

  g_array_append_val (session->probes, probe);
  g_mutex_unlock (&session->probe_lock);

  return probe.id;
}

gboolean
itrace_session_remove_probe (ITraceSession * session,
                             guint32 id,
                             GumAddress * address)
{
  gboolean found = FALSE;

  g_mutex_lock (&session->probe_lock);
  GArray * probes = session->probes;
  for (guint i = 0; i != probes->len && !found; i++)
  {
    const ITraceProbe * probe = &g_array_index (probes, ITraceProbe, i);
    if (probe->id == id)
    {
      *address = probe->address;
      g_array_remove_index (probes, i);
      found = TRUE;
    }
  }
  g_mutex_unlock (&session->probe_lock);

  return found;
}

guint
itrace_session_find_blocks (ITraceSession * session,
                            GumAddress address,
                            GumAddress * starts,
                            guint capacity)
{
  guint n = 0;

  g_mutex_lock (&session->probe_lock);
  GHashTableIter iter;
  gpointer start, end;
  g_hash_table_iter_init (&iter, session->blocks);
  while (n != capacity && g_hash_table_iter_next (&iter, &start, &end))
  {
    if (address >= GPOINTER_TO_SIZE (start) && address < GPOINTER_TO_SIZE (end))
      starts[n++] = GPOINTER_TO_SIZE (start);
  }
  g_mutex_unlock (&session->probe_lock);

  return n;
}

guint
itrace_session_find_syscall_blocks (ITraceSession * session,
                                    GumAddress * starts,
                                    guint capacity)
{
  guint n = 0;

  g_mutex_lock (&session->probe_lock);
  GHashTableIter iter;
  gpointer start;
  g_hash_table_iter_init (&iter, session->syscall_blocks);
  while (g_hash_table_iter_next (&iter, &start, NULL))
  {
    if (n != capacity)
      starts[n] = GPOINTER_TO_SIZE (start);
    n++;
  }
  g_mutex_unlock (&session->probe_lock);

  return n;
}

void
transform (GumStalkerIterator * iterator,
           GumStalkerOutput * output,
           gpointer user_data)
{
  ITraceSession * session = user_data;
#if defined (HAVE_I386)
  GumX86Writer * cw = output->writer.x86;
#else
  GumArm64Writer * cw = output->writer.arm64;
#endif
  csh capstone = gum_stalker_iterator_get_capstone (iterator);

  guint num_instructions = 0;
  GumAddress compiled_block_address = 0;
  GumAddress block_address = 0;
  guint block_code_start = 0;
  gboolean in_scope = TRUE;
  gboolean contains_syscall = FALSE;
  gboolean cacheable = TRUE;
  gboolean records_all_registers = session->registers == ITRACE_REGISTERS_ALL;
  guint log_buf_offset = initial_log_buf_offset (records_all_registers);

  GArray * writes = g_array_new (FALSE, FALSE, sizeof (ITraceBlockWrite));
  GArray * probes = g_array_new (FALSE, FALSE, sizeof (ITraceProbe));

  const cs_insn * insn;
  while (gum_stalker_iterator_next (iterator, &insn))
  {
    num_instructions++;

    gboolean is_first_in_block = num_instructions == 1;

    if (is_first_in_block)
    {
      compiled_block_address = insn->address;
      block_address = insn->address;
      in_scope = is_in_scope (session, block_address);
    }

    if (is_first_in_block && session->state == ITRACE_STATE_CREATED)
    {
      gum_stalker_iterator_put_callout (iterator, on_first_block_hit, session, NULL);
      cacheable = FALSE;
    }

    if (session->end_address == insn->address)
    {
      gum_stalker_iterator_put_callout (iterator, on_end_instruction_hit, session, NULL);
      cacheable = FALSE;
    }

    if (!in_scope)
    {
      gum_stalker_iterator_keep (iterator);
      continue;
    }

    if (is_first_in_block && records_all_registers)
      put_return_address (iterator, cw, writes);

    gboolean insn_is_syscall = is_syscall (insn);
    contains_syscall |= insn_is_syscall;

    collect_probes (session, insn->address, insn_is_syscall, probes);
    if (probes->len != 0)
      cacheable = FALSE;
    ITraceInstructionFate fate = put_patches (iterator, session, probes, insn->address - block_address, &log_buf_offset, writes);
    put_memory_samples (iterator, cw, session, probes);
    put_register_samples (iterator, cw, session, probes, insn->address - block_address, &log_buf_offset, writes);

    gboolean is_kept_syscall = fate == ITRACE_INSTRUCTION_KEPT && insn_is_syscall;
    gboolean is_last_in_block = (fate == ITRACE_INSTRUCTION_KEPT && ends_block (capstone, insn)) ||
        fate == ITRACE_INSTRUCTION_REDIRECTED || is_kept_syscall;

    if (is_kept_syscall && !records_all_registers)
      put_syscall_inputs (iterator, cw, session, insn->address - block_address, &log_buf_offset, writes);
    if (fate == ITRACE_INSTRUCTION_KEPT && !records_all_registers && enters_or_leaves_function (capstone, insn))
      put_stack_pointer (iterator, cw, session, insn->address - block_address, &log_buf_offset, writes);

    cs_regs regs_written;
    uint8_t num_regs_written = 0;
    if (records_all_registers)
      collect_registers_written (capstone, insn, regs_written, &num_regs_written);
    if (is_kept_syscall)
      add_syscall_results (regs_written, &num_regs_written);

#if defined (HAVE_I386)
    x86_reg session_reg = gum_stalker_iterator_get_user_data_reg (iterator);
    GumX86Reg session_gum = gum_x86_reg_from_capstone (session_reg);

    if (is_last_in_block)
    {
      gboolean spill_base = session_reg != SESSION_BASE_REG;

      if (spill_base)
      {
        gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum,
            G_STRUCT_OFFSET (ITraceSession, saved_base), SESSION_BASE_GUM_REG);
        gum_x86_writer_put_mov_reg_reg (cw, SESSION_BASE_GUM_REG, session_gum);
        session_gum = SESSION_BASE_GUM_REG;
      }

      gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum,
          G_STRUCT_OFFSET (ITraceSession, saved_regs), GUM_X86_RAX);

      gum_x86_writer_put_mov_reg_address (cw, GUM_X86_RAX, block_address & ITRACE_BLOCK_ADDRESS_MASK);
      gum_x86_writer_put_bswap_reg (cw, GUM_X86_RAX);
      gum_x86_writer_put_lea_reg_reg_offset (cw, GUM_X86_RAX, GUM_X86_RAX, ((log_buf_offset & 0xff) << 8) | (log_buf_offset >> 8));
      gum_x86_writer_put_bswap_reg (cw, GUM_X86_RAX);
      gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum,
          G_STRUCT_OFFSET (ITraceSession, log_buf), GUM_X86_RAX);

      gum_x86_writer_put_mov_reg_address (cw, GUM_X86_RAX, (GumAddress) log_buf_offset);
      gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum,
          G_STRUCT_OFFSET (ITraceSession, pending_size), GUM_X86_RAX);

      gum_x86_writer_put_lea_reg_reg_offset (cw, GUM_X86_RSP,
          GUM_X86_RSP, -RED_ZONE_SIZE);
      gum_x86_writer_put_call_address (cw, GUM_ADDRESS (itrace_write_impl));
      gum_x86_writer_put_lea_reg_reg_offset (cw, GUM_X86_RSP,
          GUM_X86_RSP, RED_ZONE_SIZE);

      gum_x86_writer_put_mov_reg_reg_offset_ptr (cw, GUM_X86_RAX, session_gum,
          G_STRUCT_OFFSET (ITraceSession, saved_regs));

      if (spill_base)
      {
        gum_x86_writer_put_mov_reg_reg_offset_ptr (cw, SESSION_BASE_GUM_REG,
            SESSION_BASE_GUM_REG, G_STRUCT_OFFSET (ITraceSession, saved_base));
      }
    }
#else
    arm64_reg session_reg = gum_stalker_iterator_get_user_data_reg (iterator);

    if (is_last_in_block)
    {
      gboolean spill_base = session_reg != SESSION_BASE_REG;

      if (spill_base)
      {
        gum_arm64_writer_put_str_reg_reg_offset (cw, SESSION_BASE_REG, session_reg,
            G_STRUCT_OFFSET (ITraceSession, saved_base));
        gum_arm64_writer_put_mov_reg_reg (cw, SESSION_BASE_REG, session_reg);
        session_reg = SESSION_BASE_REG;
      }

      gum_arm64_writer_put_stp_reg_reg_reg_offset (cw, ARM64_REG_X27, ARM64_REG_LR,
          session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs), GUM_INDEX_SIGNED_OFFSET);
      gum_arm64_writer_put_ldr_reg_address (cw, ARM64_REG_X27, block_address & ITRACE_BLOCK_ADDRESS_MASK);
      gum_arm64_writer_put_movk_reg_imm (cw, ARM64_REG_X27, log_buf_offset, ITRACE_RECORD_SIZE_SHIFT);
      gum_arm64_writer_put_str_reg_reg_offset (cw, ARM64_REG_X27, session_reg, G_STRUCT_OFFSET (ITraceSession, log_buf));
      gum_arm64_writer_put_ldr_reg_u64 (cw, ARM64_REG_X27, log_buf_offset);
      gum_arm64_writer_put_str_reg_reg_offset (cw, ARM64_REG_X27, session_reg, G_STRUCT_OFFSET (ITraceSession, pending_size));

      gum_arm64_writer_put_ldr_reg_address (cw, ARM64_REG_X27, GUM_ADDRESS (itrace_write_impl));
      gum_arm64_writer_put_blr_reg (cw, ARM64_REG_X27);

      gum_arm64_writer_put_ldp_reg_reg_reg_offset (cw, ARM64_REG_X27, ARM64_REG_LR,
          session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs), GUM_INDEX_SIGNED_OFFSET);

      if (spill_base)
      {
        gum_arm64_writer_put_ldr_reg_reg_offset (cw, SESSION_BASE_REG, SESSION_BASE_REG,
            G_STRUCT_OFFSET (ITraceSession, saved_base));
      }
    }
#endif

    if (fate == ITRACE_INSTRUCTION_SKIPPED)
      continue;

    if (fate == ITRACE_INSTRUCTION_REDIRECTED)
    {
      gum_stalker_iterator_put_chaining_jump (iterator, GSIZE_TO_POINTER (branch_target (insn)));
      continue;
    }

    gum_stalker_iterator_keep (iterator);

    if (is_kept_syscall)
    {
      GumAddress syscall_end = insn->address + insn->size;
      guint code_end = code_offset (cw);

      announce_block (session, compiled_block_address, block_address, syscall_end - block_address, TRUE, log_buf_offset, writes,
          cw->pc - (code_end - block_code_start), code_end - block_code_start, ITRACE_TERMINATOR_OTHER);
      cacheable = FALSE;

      block_address = syscall_end;
      block_code_start = code_end;
      contains_syscall = FALSE;
      log_buf_offset = initial_log_buf_offset (records_all_registers);
      g_array_set_size (writes, 0);

      if (records_all_registers)
        put_return_address (iterator, cw, writes);
      put_register_writes (iterator, cw, session, regs_written, num_regs_written, 0, &log_buf_offset, writes);
      continue;
    }

    if (is_last_in_block)
      continue;

    guint block_offset = (insn->address + insn->size) - block_address;
    put_register_writes (iterator, cw, session, regs_written, num_regs_written, block_offset, &log_buf_offset, writes);
  }

  guint32 block_size = (insn->address + insn->size) - block_address;
  guint16 terminator = classify_terminator (capstone, insn);
  guint32 compiled_code_size = code_offset (cw) - block_code_start;
  GumAddress compiled_address = cw->pc - compiled_code_size;

  if (cacheable)
  {
    save_block_summary (iterator, block_size, log_buf_offset, compiled_code_size, terminator, in_scope, contains_syscall,
        writes);
  }
  else
  {
    gum_stalker_iterator_mark_uncacheable (iterator);
  }

  if (in_scope && block_size != 0)
  {
    announce_block (session, compiled_block_address, block_address, block_size, contains_syscall, log_buf_offset, writes,
        compiled_address, compiled_code_size, terminator);
  }

  g_array_free (probes, TRUE);
  g_array_free (writes, TRUE);
}

void
restore (const GumStalkerCachedBlock * available_blocks,
         guint n_blocks,
         const GumStalkerCachedBlock * requested_block,
         GumStalkerRestoreResult * results,
         gpointer user_data)
{
  ITraceSession * session = user_data;

  for (guint i = 0; i != n_blocks; i++)
  {
    const GumStalkerCachedBlock * block = &available_blocks[i];
    const ITraceBlockSummary * summary = block->cache_data;
    GumAddress block_address = GUM_ADDRESS (block->real_start);

    GumStalkerRestoreResult result = judge_cached_block (session, block, requested_block);
    if (result != GUM_STALKER_RESTORE_ACCEPTED)
    {
      results[i] = result;
      continue;
    }

    if (summary->in_scope)
    {
      remember_block (session, block_address, block_address + summary->block_size, summary->contains_syscall);
      emit_compile_event (session, block_address, summary->block_size, summary->record_size, summary->writes,
          (guint16) summary->num_writes, GUM_ADDRESS (block->code_start), summary->compiled_size, summary->terminator);
    }
  }
}

static GumStalkerRestoreResult
judge_cached_block (ITraceSession * session,
                    const GumStalkerCachedBlock * block,
                    const GumStalkerCachedBlock * requested_block)
{
  const ITraceBlockSummary * summary = block->cache_data;
  GumAddress block_address = GUM_ADDRESS (block->real_start);
  GumAddress block_end = block_address + summary->block_size;

  if (session->state == ITRACE_STATE_CREATED && block == requested_block)
    return GUM_STALKER_RESTORE_REJECTED;

  if (summary->in_scope != is_in_scope (session, block_address))
    return GUM_STALKER_RESTORE_REJECTED;

  if (session->end_address >= block_address && session->end_address < block_end)
    return GUM_STALKER_RESTORE_REJECTED;

  if (has_probes_within (session, block_address, block_end, summary->contains_syscall))
    return GUM_STALKER_RESTORE_REJECTED;

  return GUM_STALKER_RESTORE_ACCEPTED;
}

static guint
initial_log_buf_offset (gboolean records_all_registers)
{
#if defined (HAVE_I386)
  return 8;
#else
  return records_all_registers ? 16 : 8;
#endif
}

static gboolean
is_in_scope (ITraceSession * session,
             GumAddress address)
{
  GArray * ranges = session->scope_ranges;
  gboolean in_ranges = FALSE;

  guint low = 0;
  guint high = ranges->len;
  while (low != high && !in_ranges)
  {
    guint mid = (low + high) / 2;
    const GumMemoryRange * range = &g_array_index (ranges, GumMemoryRange, mid);

    if (address < range->base_address)
      high = mid;
    else if (address >= range->base_address + range->size)
      low = mid + 1;
    else
      in_ranges = TRUE;
  }

  return in_ranges == (session->scope_selection == ITRACE_SCOPE_INCLUDE);
}

static void
on_first_block_hit (GumCpuContext * cpu_context,
                    gpointer user_data)
{
  ITraceSession * session = user_data;

  if (session->state != ITRACE_STATE_CREATED)
    return;
  session->state = ITRACE_STATE_STARTED;

#if defined (HAVE_I386)
  guint32 num_regs = 17;
#else
  guint32 num_regs =
      1 +                              /* pc */
      1 +                              /* sp */
      1 +                              /* nzcv */
      G_N_ELEMENTS (cpu_context->x) +  /* x0-x28 */
      1 +                              /* fp */
      1 +                              /* lr */
      G_N_ELEMENTS (cpu_context->v);   /* v0-v31 */
#endif
  guint32 context_size = sizeof (GumCpuContext);

  gsize payload_size = 4 + 4 + (num_regs * 8) + context_size;

  guint8 * p = begin_event (session, ITRACE_EVENT_START, payload_size);

  memcpy (p, &num_regs, 4); p += 4;
  memcpy (p, &context_size, 4); p += 4;

#if defined (HAVE_I386)
  write_reg_spec (&p, "rip", 8);
  write_reg_spec (&p, "r15", 8);
  write_reg_spec (&p, "r14", 8);
  write_reg_spec (&p, "r13", 8);
  write_reg_spec (&p, "r12", 8);
  write_reg_spec (&p, "r11", 8);
  write_reg_spec (&p, "r10", 8);
  write_reg_spec (&p, "r9", 8);
  write_reg_spec (&p, "r8", 8);
  write_reg_spec (&p, "rdi", 8);
  write_reg_spec (&p, "rsi", 8);
  write_reg_spec (&p, "rbp", 8);
  write_reg_spec (&p, "rsp", 8);
  write_reg_spec (&p, "rbx", 8);
  write_reg_spec (&p, "rdx", 8);
  write_reg_spec (&p, "rcx", 8);
  write_reg_spec (&p, "rax", 8);
#else
  write_reg_spec (&p, "pc", sizeof (cpu_context->pc));
  write_reg_spec (&p, "sp", sizeof (cpu_context->sp));
  write_reg_spec (&p, "nzcv", sizeof (cpu_context->nzcv));

  for (guint i = 0; i != G_N_ELEMENTS (cpu_context->x); i++)
  {
    gchar name[4];
    format_reg_name (name, 'x', i);
    write_reg_spec (&p, name, sizeof (cpu_context->x[0]));
  }

  write_reg_spec (&p, "fp", sizeof (cpu_context->fp));
  write_reg_spec (&p, "lr", sizeof (cpu_context->lr));

  for (guint i = 0; i != G_N_ELEMENTS (cpu_context->v); i++)
  {
    gchar name[4];
    format_reg_name (name, 'v', i);
    write_reg_spec (&p, name, sizeof (cpu_context->v[0]));
  }
#endif

  memcpy (p, cpu_context, context_size);

  end_event (session);
}

static void
on_end_instruction_hit (GumCpuContext * cpu_context,
                        gpointer user_data)
{
  ITraceSession * session = user_data;

  if (session->state != ITRACE_STATE_STARTED)
    return;
  session->state = ITRACE_STATE_ENDED;

  emit_event (session, ITRACE_EVENT_END, NULL, 0);

  on_end (session);
}

static void
put_return_address (GumStalkerIterator * iterator,
                    ITraceWriter * cw,
                    GArray * writes)
{
#if defined (HAVE_ARM64)
  arm64_reg session_reg = gum_stalker_iterator_get_user_data_reg (iterator);
  gum_arm64_writer_put_str_reg_reg_offset (cw, ARM64_REG_LR, session_reg, G_STRUCT_OFFSET (ITraceSession, log_buf) + 8);

  ITraceBlockWrite lr_write = { 0, 33 };
  g_array_append_val (writes, lr_write);
#endif
}

static void
collect_probes (ITraceSession * session,
                GumAddress address,
                gboolean at_syscall,
                GArray * probes)
{
  g_array_set_size (probes, 0);

  g_mutex_lock (&session->probe_lock);
  GArray * all = session->probes;
  for (guint i = 0; i != all->len; i++)
  {
    const ITraceProbe * probe = &g_array_index (all, ITraceProbe, i);
    gboolean applies = (probe->site == ITRACE_SITE_SYSCALLS) ? at_syscall : probe->address == address;
    if (applies)
      g_array_append_vals (probes, probe, 1);
  }
  g_mutex_unlock (&session->probe_lock);
}

static ITraceInstructionFate
put_patches (GumStalkerIterator * iterator,
             ITraceSession * session,
             GArray * probes,
             guint32 block_offset,
             guint * log_buf_offset,
             GArray * writes)
{
  ITraceInstructionFate fate = ITRACE_INSTRUCTION_KEPT;

  for (guint i = 0; i != probes->len; i++)
  {
    const ITraceProbe * probe = &g_array_index (probes, ITraceProbe, i);
    if (probe->kind != ITRACE_PROBE_PATCH)
      continue;

    ITraceProbe * site = g_memdup2 (probe, sizeof (ITraceProbe));
    site->session = session;

    switch (probe->patch)
    {
      case ITRACE_PATCH_SET_REGISTER:
        site->first_reg = probe->reg_index;
        site->num_regs = (session->registers == ITRACE_REGISTERS_ALL) ? 1 : 0;
        break;
      case ITRACE_PATCH_CALLOUT:
        site->first_reg = ITRACE_FIRST_GPR_INDEX;
        site->num_regs = (session->registers == ITRACE_REGISTERS_ALL) ? ITRACE_GPR_COUNT : 0;
        break;
      case ITRACE_PATCH_BRANCH:
        fate = (probe->outcome == ITRACE_BRANCH_TAKEN) ? ITRACE_INSTRUCTION_REDIRECTED : ITRACE_INSTRUCTION_SKIPPED;
        break;
      default:
        fate = ITRACE_INSTRUCTION_SKIPPED;
        break;
    }

    site->log_offset = G_STRUCT_OFFSET (ITraceSession, log_buf) + *log_buf_offset;
    for (guint32 j = 0; j != site->num_regs; j++)
    {
      ITraceBlockWrite write = { block_offset, site->first_reg + j };
      g_array_append_val (writes, write);
    }
    *log_buf_offset += site->num_regs * 8;

    gum_stalker_iterator_put_callout (iterator, on_patch_hit, site, (GDestroyNotify) free_probe);
  }

  return fate;
}

static void
on_patch_hit (GumCpuContext * cpu_context,
              gpointer user_data)
{
  const ITraceProbe * probe = user_data;
  guint64 * regs = (guint64 *) cpu_context;

  guint64 header = ((guint64) (8 | ITRACE_RECORD_KIND_PATCH) << ITRACE_RECORD_SIZE_SHIFT) | probe->id;
  write_record (probe->session->buffer, (const guint8 *) &header, sizeof (header));

  if (probe->patch == ITRACE_PATCH_SET_REGISTER)
    regs[probe->reg_index] = probe->value;
  else if (probe->patch == ITRACE_PATCH_CALLOUT)
    probe->callout (cpu_context, probe->callout_data);

  memcpy ((guint8 *) probe->session + probe->log_offset, regs + probe->first_reg, probe->num_regs * 8);
}

static void
put_memory_samples (GumStalkerIterator * iterator,
                    ITraceWriter * cw,
                    ITraceSession * session,
                    GArray * probes)
{
  gboolean user_data_reg_released = FALSE;

  for (guint i = 0; i != probes->len; i++)
  {
    const ITraceProbe * probe = &g_array_index (probes, ITraceProbe, i);
    if (probe->kind != ITRACE_PROBE_MEMORY_SAMPLE)
      continue;

    ITraceProbe * site = g_memdup2 (probe, sizeof (ITraceProbe));
    site->session = session;

    if (probe->num_conditions == 0)
    {
      gum_stalker_iterator_put_callout (iterator, on_memory_sample_hit, site, (GDestroyNotify) free_probe);
      continue;
    }

    if (!user_data_reg_released)
    {
      gum_stalker_iterator_release_user_data_reg (iterator);
      user_data_reg_released = TRUE;
    }
    put_conditional_sample (iterator, cw, site);
  }
}

static void
on_memory_sample_hit (GumCpuContext * cpu_context,
                      gpointer user_data)
{
  const ITraceProbe * probe = user_data;
  const ITraceSession * session = probe->session;

#if defined (HAVE_I386)
  GumAddress sp = cpu_context->rsp;
#else
  GumAddress sp = cpu_context->sp;
#endif
  GumAddress address = ((guint64 *) cpu_context)[probe->reg_index] + probe->offset;
  ITraceSampleStatus status = ITRACE_SAMPLE_COMPLETE;

  if (probe->source == ITRACE_SAMPLE_SOURCE_INDIRECT)
  {
    GumAddress pointer;
    if (read_memory (session, sp, address, sizeof (pointer), (guint8 *) &pointer) == sizeof (pointer))
      address = gum_strip_code_address (pointer);
    else
      status = ITRACE_SAMPLE_POINTER_FAULT;
  }

  guint8 record[ITRACE_SAMPLE_HEADER_SIZE + ITRACE_SAMPLE_MAX_SIZE + 8];
  gsize length = 0;
  if (status == ITRACE_SAMPLE_COMPLETE)
    length = read_sample_data (session, sp, address, sample_size (probe, (const guint64 *) cpu_context), probe->read,
        record + ITRACE_SAMPLE_HEADER_SIZE, &status);

  gsize size = ITRACE_SAMPLE_HEADER_SIZE + ((length + 7) & ~(gsize) 7);
  memset (record + ITRACE_SAMPLE_HEADER_SIZE + length, 0, size - ITRACE_SAMPLE_HEADER_SIZE - length);

  guint64 header = ((guint64) (size | ITRACE_RECORD_KIND_SAMPLE) << ITRACE_RECORD_SIZE_SHIFT) | probe->id;
  guint32 status_value = status;
  guint32 length_value = length;
  memcpy (record, &header, 8);
  memcpy (record + 8, &address, 8);
  memcpy (record + 16, &status_value, 4);
  memcpy (record + 20, &length_value, 4);

  write_record (probe->session->buffer, record, size);
}

static void
put_register_samples (GumStalkerIterator * iterator,
                      ITraceWriter * cw,
                      ITraceSession * session,
                      GArray * probes,
                      guint32 block_offset,
                      guint * log_buf_offset,
                      GArray * writes)
{
  for (guint i = 0; i != probes->len; i++)
  {
    const ITraceProbe * probe = &g_array_index (probes, ITraceProbe, i);
    if (probe->kind != ITRACE_PROBE_REGISTER_SAMPLE)
      continue;

    cs_regs regs;
    uint8_t num_regs = 0;
    for (guint32 index = 0; index != 64; index++)
    {
      if ((probe->sampled_registers & ((guint64) 1 << index)) != 0)
        regs[num_regs++] = capstone_register_from_index (index);
    }

    put_register_writes (iterator, cw, session, regs, num_regs, block_offset, log_buf_offset, writes);
  }
}

static gsize
sample_size (const ITraceProbe * probe,
             const guint64 * regs)
{
  if (probe->length == ITRACE_SAMPLE_LENGTH_FIXED)
    return probe->size;

  guint64 count = regs[probe->length_reg_index];
  if (count > probe->size / probe->length_scale)
    return probe->size;

  return count * probe->length_scale;
}

static gsize
read_sample_data (const ITraceSession * session,
                  GumAddress sp,
                  GumAddress address,
                  gsize size,
                  ITraceSampleRead read,
                  guint8 * data,
                  ITraceSampleStatus * status)
{
  gsize n = read_memory (session, sp, address, size, data);

  if (read == ITRACE_SAMPLE_READ_CSTRING)
  {
    for (gsize i = 0; i != n; i++)
    {
      if (data[i] == 0)
      {
        *status = ITRACE_SAMPLE_COMPLETE;
        return i;
      }
    }
  }

  if (n == 0 && size != 0)
    *status = ITRACE_SAMPLE_FAULT;
  else if (n != size || read == ITRACE_SAMPLE_READ_CSTRING)
    *status = ITRACE_SAMPLE_TRUNCATED;
  else
    *status = ITRACE_SAMPLE_COMPLETE;

  return n;
}

static gsize
read_memory (const ITraceSession * session,
             GumAddress sp,
             GumAddress address,
             gsize size,
             guint8 * buffer)
{
  gboolean on_followed_stack = sp >= session->stack_base && sp < session->stack_top;
  gboolean in_live_part = address >= sp && address + size <= session->stack_top;

  if (on_followed_stack && in_live_part)
  {
    memcpy (buffer, GSIZE_TO_POINTER (address), size);
    return size;
  }

  return gum_memory_read_into (GSIZE_TO_POINTER (address), size, buffer);
}

static void
free_probe (ITraceProbe * probe)
{
  g_free (probe);
}

static gboolean
is_syscall (const cs_insn * insn)
{
#if defined (HAVE_I386)
  return insn->id == X86_INS_SYSCALL;
#else
  return insn->id == ARM64_INS_SVC;
#endif
}

static void
put_syscall_inputs (GumStalkerIterator * iterator,
                    ITraceWriter * cw,
                    ITraceSession * session,
                    guint32 block_offset,
                    guint * log_buf_offset,
                    GArray * writes)
{
#if defined (HAVE_I386)
  const guint16 inputs[] = { X86_REG_RAX, X86_REG_RDI, X86_REG_RSI, X86_REG_RDX, X86_REG_R10, X86_REG_R8, X86_REG_R9 };
#else
  const guint16 inputs[] = {
    ARM64_REG_X0, ARM64_REG_X1, ARM64_REG_X2, ARM64_REG_X3, ARM64_REG_X4, ARM64_REG_X5, ARM64_REG_X6, ARM64_REG_X7,
    ARM64_REG_X8, ARM64_REG_X16,
  };
#endif

  put_register_writes (iterator, cw, session, inputs, G_N_ELEMENTS (inputs), block_offset, log_buf_offset, writes);
}

static gboolean
enters_or_leaves_function (csh capstone,
                           const cs_insn * insn)
{
  ITraceTerminator terminator = classify_terminator (capstone, insn);
  return terminator == ITRACE_TERMINATOR_CALL || terminator == ITRACE_TERMINATOR_RETURN;
}

static void
put_stack_pointer (GumStalkerIterator * iterator,
                   ITraceWriter * cw,
                   ITraceSession * session,
                   guint32 block_offset,
                   guint * log_buf_offset,
                   GArray * writes)
{
#if defined (HAVE_I386)
  const guint16 stack_pointer[] = { X86_REG_RSP };
#else
  const guint16 stack_pointer[] = { ARM64_REG_SP };
#endif

  put_register_writes (iterator, cw, session, stack_pointer, G_N_ELEMENTS (stack_pointer), block_offset, log_buf_offset, writes);
}

static void
collect_registers_written (csh capstone,
                           const cs_insn * insn,
                           cs_regs regs,
                           uint8_t * num_regs)
{
  cs_regs regs_read;
  uint8_t num_regs_read;
  cs_regs_access (capstone, insn, regs_read, &num_regs_read, regs, num_regs);
  for (uint8_t i = 0; i != *num_regs; i++)
    regs[i] = register_to_full_size_register (regs[i]);
}

static void
add_syscall_results (cs_regs regs,
                     uint8_t * num_regs)
{
#if defined (HAVE_I386)
  const guint16 results[] = { X86_REG_RAX, X86_REG_RDX };
#else
  const guint16 results[] = { ARM64_REG_X0, ARM64_REG_X1, ARM64_REG_NZCV };
#endif

  for (guint i = 0; i != G_N_ELEMENTS (results); i++)
  {
    if (!contains_register (regs, *num_regs, results[i]))
      regs[(*num_regs)++] = results[i];
  }
}

static gboolean
contains_register (const cs_regs regs,
                   uint8_t num_regs,
                   guint16 reg)
{
  for (uint8_t i = 0; i != num_regs; i++)
  {
    if (regs[i] == reg)
      return TRUE;
  }

  return FALSE;
}

static guint
code_offset (ITraceWriter * cw)
{
#if defined (HAVE_I386)
  return gum_x86_writer_offset (cw);
#else
  return gum_arm64_writer_offset (cw);
#endif
}

static void
announce_block (ITraceSession * session,
                GumAddress compiled_block_address,
                GumAddress block_address,
                guint32 block_size,
                gboolean contains_syscall,
                guint32 record_size,
                GArray * writes,
                GumAddress compiled_address,
                guint32 compiled_size,
                guint16 terminator)
{
  remember_block (session, compiled_block_address, block_address + block_size, contains_syscall);
  emit_compile_event (session, block_address, block_size, record_size, (const ITraceBlockWrite *) writes->data,
      (guint16) writes->len, compiled_address, compiled_size, terminator);
}

static void
save_block_summary (GumStalkerIterator * iterator,
                    guint32 block_size,
                    guint32 record_size,
                    guint32 compiled_size,
                    guint16 terminator,
                    gboolean in_scope,
                    gboolean contains_syscall,
                    GArray * writes)
{
  gsize writes_size = writes->len * sizeof (ITraceBlockWrite);
  gsize summary_size = sizeof (ITraceBlockSummary) + writes_size;
  ITraceBlockSummary * summary = g_malloc0 (summary_size);

  summary->block_size = block_size;
  summary->record_size = record_size;
  summary->compiled_size = compiled_size;
  summary->terminator = terminator;
  summary->in_scope = in_scope;
  summary->contains_syscall = contains_syscall;
  summary->num_writes = writes->len;
  memcpy (summary->writes, writes->data, writes_size);

  gum_stalker_iterator_set_cache_data (iterator, summary, summary_size);

  g_free (summary);
}

static void
remember_block (ITraceSession * session,
                GumAddress start,
                GumAddress end,
                gboolean contains_syscall)
{
  g_mutex_lock (&session->probe_lock);
  g_hash_table_insert (session->blocks, GSIZE_TO_POINTER (start), GSIZE_TO_POINTER (end));
  if (contains_syscall)
    g_hash_table_insert (session->syscall_blocks, GSIZE_TO_POINTER (start), NULL);
  g_mutex_unlock (&session->probe_lock);
}

static void
emit_compile_event (ITraceSession * session,
                    GumAddress block_address,
                    guint32 block_size,
                    guint32 record_size,
                    const ITraceBlockWrite * writes,
                    guint16 num_writes,
                    GumAddress compiled_address,
                    guint32 compiled_size,
                    guint16 terminator)
{
  GumModule * m = gum_module_map_find (session->modules, block_address);

  const gchar * module_path = NULL;
  GumAddress module_base = 0;
  gchar * name_buf = NULL;

  if (m != NULL)
  {
    const GumMemoryRange * range = gum_module_get_range (m);
    module_base = range->base_address;
    module_path = gum_module_get_path (m);
    name_buf = g_strdup_printf ("%s!0x%x",
        gum_module_get_name (m),
        (guint) (block_address - module_base));
  }
  else
  {
    name_buf = g_strdup_printf ("0x%" G_GINT64_MODIFIER "x", block_address);
  }

  guint16 name_size = (guint16) strlen (name_buf);
  guint16 module_path_size = (module_path != NULL)
      ? (guint16) strlen (module_path)
      : 0;

  gsize writes_size = num_writes * sizeof (ITraceBlockWrite);
  gsize payload_size =
      8 +                  /* block_address */
      4 +                  /* block_size */
      4 +                  /* record_size */
      2 +                  /* num_writes */
      2 +                  /* name_size */
      8 +                  /* compiled_address */
      4 +                  /* compiled_size */
      8 +                  /* module_base */
      2 +                  /* module_path_size */
      2 +                  /* terminator */
      writes_size +
      name_size +
      module_path_size +
      block_size;

  guint8 * p = begin_event (session, ITRACE_EVENT_COMPILE, payload_size);

  memcpy (p, &block_address, 8); p += 8;
  memcpy (p, &block_size, 4); p += 4;
  memcpy (p, &record_size, 4); p += 4;
  memcpy (p, &num_writes, 2); p += 2;
  memcpy (p, &name_size, 2); p += 2;
  memcpy (p, &compiled_address, 8); p += 8;
  memcpy (p, &compiled_size, 4); p += 4;
  memcpy (p, &module_base, 8); p += 8;
  memcpy (p, &module_path_size, 2); p += 2;
  memcpy (p, &terminator, 2); p += 2;

  memcpy (p, writes, writes_size); p += writes_size;

  memcpy (p, name_buf, name_size); p += name_size;
  if (module_path_size > 0)
  {
    memcpy (p, module_path, module_path_size);
    p += module_path_size;
  }

  memcpy (p, (const guint8 *) (gsize) block_address, block_size);

  end_event (session);

  g_free (name_buf);
}

static gboolean
has_probes_within (ITraceSession * session,
                   GumAddress start,
                   GumAddress end,
                   gboolean contains_syscall)
{
  gboolean found = FALSE;

  g_mutex_lock (&session->probe_lock);
  GArray * probes = session->probes;
  for (guint i = 0; i != probes->len && !found; i++)
  {
    const ITraceProbe * probe = &g_array_index (probes, ITraceProbe, i);
    found = (probe->site == ITRACE_SITE_SYSCALLS)
        ? contains_syscall
        : probe->address >= start && probe->address < end;
  }
  g_mutex_unlock (&session->probe_lock);

  return found;
}

static gboolean
ends_block (csh capstone,
            const cs_insn * insn)
{
#if defined (HAVE_I386)
  if (cs_insn_group (capstone, insn, CS_GRP_CALL))
  {
    const cs_x86_op * target = &insn->detail->x86.operands[0];
    return target->type != X86_OP_IMM || (guint64) target->imm != insn->address + insn->size;
  }
#endif

  return cs_insn_group (capstone, insn, CS_GRP_CALL) ||
      cs_insn_group (capstone, insn, CS_GRP_JUMP) ||
      cs_insn_group (capstone, insn, CS_GRP_RET);
}

static ITraceTerminator
classify_terminator (csh capstone,
                     const cs_insn * insn)
{
  if (!ends_block (capstone, insn))
    return ITRACE_TERMINATOR_OTHER;

  if (cs_insn_group (capstone, insn, CS_GRP_CALL))
    return ITRACE_TERMINATOR_CALL;

  if (cs_insn_group (capstone, insn, CS_GRP_RET))
    return ITRACE_TERMINATOR_RETURN;

  return ITRACE_TERMINATOR_JUMP;
}

static GumAddress
branch_target (const cs_insn * insn)
{
#if defined (HAVE_I386)
  const cs_x86 * x86 = &insn->detail->x86;
  return x86->operands[x86->op_count - 1].imm;
#else
  const cs_arm64 * arm64 = &insn->detail->arm64;
  return arm64->operands[arm64->op_count - 1].imm;
#endif
}

#if defined (HAVE_ARM64)

static void
panic (ITraceSession * session,
       const char * format,
       ...)
{
  va_list args;
  va_start (args, format);
  gchar * message = g_strdup_vprintf (format, args);
  va_end (args);

  emit_event (session, ITRACE_EVENT_PANIC, (const guint8 *) message, strlen (message));

  g_free (message);
}

#endif

#if defined (HAVE_I386)

static void
put_conditional_sample (GumStalkerIterator * iterator,
                        GumX86Writer * cw,
                        ITraceProbe * site)
{
  GumX86Reg scratch = pick_scratch_register (site);
  gconstpointer mismatch = cw->code + 1;
  gconstpointer done = cw->code + 2;

  gum_x86_writer_put_lea_reg_reg_offset (cw, GUM_X86_RSP, GUM_X86_RSP, -RED_ZONE_SIZE);
  gum_x86_writer_put_pushfx (cw);
  gum_x86_writer_put_push_reg (cw, scratch);
  for (guint32 i = 0; i != site->num_conditions; i++)
  {
    const ITraceSampleCondition * condition = &site->conditions[i];
    gum_x86_writer_put_mov_reg_u64 (cw, scratch, condition->value);
    gum_x86_writer_put_cmp_reg_reg (cw, register_from_index (condition->reg_index), scratch);
    gum_x86_writer_put_jcc_near_label (cw, X86_INS_JNE, mismatch, GUM_NO_HINT);
  }

  gum_x86_writer_put_pop_reg (cw, scratch);
  gum_x86_writer_put_popfx (cw);
  gum_x86_writer_put_lea_reg_reg_offset (cw, GUM_X86_RSP, GUM_X86_RSP, RED_ZONE_SIZE);
  gum_stalker_iterator_put_callout (iterator, on_memory_sample_hit, site, (GDestroyNotify) free_probe);
  gum_x86_writer_put_jmp_near_label (cw, done);

  gum_x86_writer_put_label (cw, mismatch);
  gum_x86_writer_put_pop_reg (cw, scratch);
  gum_x86_writer_put_popfx (cw);
  gum_x86_writer_put_lea_reg_reg_offset (cw, GUM_X86_RSP, GUM_X86_RSP, RED_ZONE_SIZE);

  gum_x86_writer_put_label (cw, done);
}

static GumX86Reg
pick_scratch_register (const ITraceProbe * site)
{
  const GumX86Reg candidates[] = { GUM_X86_RAX, GUM_X86_RCX, GUM_X86_RDX, GUM_X86_RBX, GUM_X86_RSI };
  guint i = 0;

  while (condition_uses_register (site, candidates[i]))
    i++;

  return candidates[i];
}

static gboolean
condition_uses_register (const ITraceProbe * site,
                         GumX86Reg reg)
{
  for (guint32 i = 0; i != site->num_conditions; i++)
  {
    if (register_from_index (site->conditions[i].reg_index) == reg)
      return TRUE;
  }

  return FALSE;
}

static GumX86Reg
register_from_index (guint32 index)
{
  const GumX86Reg registers[] = {
    GUM_X86_RIP, GUM_X86_R15, GUM_X86_R14, GUM_X86_R13, GUM_X86_R12, GUM_X86_R11, GUM_X86_R10, GUM_X86_R9, GUM_X86_R8,
    GUM_X86_RDI, GUM_X86_RSI, GUM_X86_RBP, GUM_X86_RSP, GUM_X86_RBX, GUM_X86_RDX, GUM_X86_RCX, GUM_X86_RAX,
  };

  return registers[index];
}

static x86_reg
capstone_register_from_index (guint32 index)
{
  const x86_reg registers[] = {
    X86_REG_RIP, X86_REG_R15, X86_REG_R14, X86_REG_R13, X86_REG_R12, X86_REG_R11, X86_REG_R10, X86_REG_R9, X86_REG_R8,
    X86_REG_RDI, X86_REG_RSI, X86_REG_RBP, X86_REG_RSP, X86_REG_RBX, X86_REG_RDX, X86_REG_RCX, X86_REG_RAX,
  };

  return registers[index];
}

static x86_reg
register_to_full_size_register (x86_reg reg)
{
  switch (reg)
  {
    case X86_REG_RAX: case X86_REG_RBX: case X86_REG_RCX: case X86_REG_RDX:
    case X86_REG_RSI: case X86_REG_RDI: case X86_REG_RSP: case X86_REG_RBP:
    case X86_REG_R8:  case X86_REG_R9:  case X86_REG_R10: case X86_REG_R11:
    case X86_REG_R12: case X86_REG_R13: case X86_REG_R14: case X86_REG_R15:
    case X86_REG_RIP: case X86_REG_EFLAGS:
      return reg;

    case X86_REG_EAX: return X86_REG_RAX;
    case X86_REG_EBX: return X86_REG_RBX;
    case X86_REG_ECX: return X86_REG_RCX;
    case X86_REG_EDX: return X86_REG_RDX;
    case X86_REG_ESI: return X86_REG_RSI;
    case X86_REG_EDI: return X86_REG_RDI;
    case X86_REG_ESP: return X86_REG_RSP;
    case X86_REG_EBP: return X86_REG_RBP;
    case X86_REG_EIP: return X86_REG_RIP;

    case X86_REG_AX: case X86_REG_AH: case X86_REG_AL: return X86_REG_RAX;
    case X86_REG_BX: case X86_REG_BH: case X86_REG_BL: return X86_REG_RBX;
    case X86_REG_CX: case X86_REG_CH: case X86_REG_CL: return X86_REG_RCX;
    case X86_REG_DX: case X86_REG_DH: case X86_REG_DL: return X86_REG_RDX;
    case X86_REG_SI: case X86_REG_SIL: return X86_REG_RSI;
    case X86_REG_DI: case X86_REG_DIL: return X86_REG_RDI;
    case X86_REG_SP: case X86_REG_SPL: return X86_REG_RSP;
    case X86_REG_BP: case X86_REG_BPL: return X86_REG_RBP;
    case X86_REG_IP: return X86_REG_RIP;

    case X86_REG_R8D:  case X86_REG_R8W:  case X86_REG_R8B:  return X86_REG_R8;
    case X86_REG_R9D:  case X86_REG_R9W:  case X86_REG_R9B:  return X86_REG_R9;
    case X86_REG_R10D: case X86_REG_R10W: case X86_REG_R10B: return X86_REG_R10;
    case X86_REG_R11D: case X86_REG_R11W: case X86_REG_R11B: return X86_REG_R11;
    case X86_REG_R12D: case X86_REG_R12W: case X86_REG_R12B: return X86_REG_R12;
    case X86_REG_R13D: case X86_REG_R13W: case X86_REG_R13B: return X86_REG_R13;
    case X86_REG_R14D: case X86_REG_R14W: case X86_REG_R14B: return X86_REG_R14;
    case X86_REG_R15D: case X86_REG_R15W: case X86_REG_R15B: return X86_REG_R15;

    default:
      return reg;
  }
}

static void
put_register_writes (GumStalkerIterator * iterator,
                     GumX86Writer * cw,
                     ITraceSession * session,
                     const uint16_t * regs,
                     uint8_t num_regs,
                     guint32 block_offset,
                     guint * log_buf_offset,
                     GArray * writes)
{
  GumX86Reg session_gum = gum_x86_reg_from_capstone (gum_stalker_iterator_get_user_data_reg (iterator));

  for (uint8_t i = 0; i != num_regs; i++)
  {
    x86_reg reg = regs[i];

    if (reg == X86_REG_EFLAGS || reg == X86_REG_RIP)
      continue;

    guint cpu_reg_index;

    switch (reg)
    {
      case X86_REG_R15: cpu_reg_index = 1; break;
      case X86_REG_R14: cpu_reg_index = 2; break;
      case X86_REG_R13: cpu_reg_index = 3; break;
      case X86_REG_R12: cpu_reg_index = 4; break;
      case X86_REG_R11: cpu_reg_index = 5; break;
      case X86_REG_R10: cpu_reg_index = 6; break;
      case X86_REG_R9:  cpu_reg_index = 7; break;
      case X86_REG_R8:  cpu_reg_index = 8; break;
      case X86_REG_RDI: cpu_reg_index = 9; break;
      case X86_REG_RSI: cpu_reg_index = 10; break;
      case X86_REG_RBP: cpu_reg_index = 11; break;
      case X86_REG_RSP: cpu_reg_index = 12; break;
      case X86_REG_RBX: cpu_reg_index = 13; break;
      case X86_REG_RDX: cpu_reg_index = 14; break;
      case X86_REG_RCX: cpu_reg_index = 15; break;
      case X86_REG_RAX: cpu_reg_index = 16; break;
      default: continue;
    }

    gsize offset = G_STRUCT_OFFSET (ITraceSession, log_buf) + *log_buf_offset;
    gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum, offset, gum_x86_reg_from_capstone (reg));

    ITraceBlockWrite write = { block_offset, cpu_reg_index };
    g_array_append_val (writes, write);

    *log_buf_offset += 8;
  }
}

const guint8 itrace_write_impl_code[] = {
  0x49, 0x89, 0x4f, 0x28,                         /* mov [r15 + 0x28], rcx            */
  0x49, 0x89, 0x57, 0x30,                         /* mov [r15 + 0x30], rdx            */
  0x49, 0x89, 0x77, 0x38,                         /* mov [r15 + 0x38], rsi            */
  0x49, 0x89, 0x7f, 0x40,                         /* mov [r15 + 0x40], rdi            */
  0x4d, 0x89, 0x47, 0x48,                         /* mov [r15 + 0x48], r8             */
  0x4d, 0x89, 0x4f, 0x50,                         /* mov [r15 + 0x50], r9             */
  0x4d, 0x89, 0x57, 0x58,                         /* mov [r15 + 0x58], r10            */
  0x4d, 0x89, 0x5f, 0x60,                         /* mov [r15 + 0x60], r11            */
  0x9f,                                           /* lahf                             */
  0x0f, 0x90, 0xc0,                               /* seto al                          */
  0x49, 0x89, 0x47, 0x68,                         /* mov [r15 + 0x68], rax            */
  0x49, 0x8b, 0x3f,                               /* mov rdi, [r15]                   */
  0x49, 0x8b, 0x4f, 0x08,                         /* mov rcx, [r15 + 0x8]             */
  0x48, 0x8b, 0x37,                               /* mov rsi, [rdi]                   */
  0x4c, 0x8b, 0x47, 0x28,                         /* mov r8, [rdi + 0x28]             */
  0x4c, 0x8b, 0x4f, 0x40,                         /* mov r9, [rdi + 0x40]             */
  0x4c, 0x8d, 0x14, 0x0e,                         /* lea r10, [rsi + rcx]             */
  0x83, 0x7f, 0x38, 0x01,                         /* cmp dword [rdi + 0x38], 0x1      */
  0x74, 0x43,                                     /* je drop_oldest                   */
  0x77, 0x19,                                     /* ja wait                          */
  0x4c, 0x89, 0xd0,                               /* mov rax, r10                     */
  0x4c, 0x29, 0xc8,                               /* sub rax, r9                      */
  0x4c, 0x39, 0xc0,                               /* cmp rax, r8                      */
  0x0f, 0x86, 0x84, 0x00, 0x00, 0x00,             /* jbe copy                         */
  /* lose: */
  0x48, 0x83, 0x47, 0x10, 0x01,                   /* add [rdi + 0x10], 0x1            */
  0xe9, 0xda, 0x00, 0x00, 0x00,                   /* jmp beach                        */
  /* wait: */
  0x49, 0xbb, 0x00, 0x00, 0x00, 0x00,             /* movabs r11, 0x800000000          */
  0x08, 0x00, 0x00, 0x00,
  /* wait_for_room: */
  0x4c, 0x89, 0xd0,                               /* mov rax, r10                     */
  0x4c, 0x29, 0xc8,                               /* sub rax, r9                      */
  0x4c, 0x39, 0xc0,                               /* cmp rax, r8                      */
  0x76, 0x65,                                     /* jbe copy                         */
  0x4c, 0x8b, 0x4f, 0x40,                         /* mov r9, [rdi + 0x40]             */
  0x49, 0x83, 0xeb, 0x01,                         /* sub r11, 0x1                     */
  0x75, 0xeb,                                     /* jne wait_for_room                */
  0xc7, 0x47, 0x38, 0x00, 0x00, 0x00,             /* mov dword [rdi + 0x38], 0x0      */
  0x00,
  0xeb, 0xce,                                     /* jmp lose                         */
  /* drop_oldest: */
  0x4c, 0x89, 0xc9,                               /* mov rcx, r9                      */
  0x45, 0x31, 0xdb,                               /* xor r11d, r11d                   */
  /* make_room: */
  0x4c, 0x89, 0xd0,                               /* mov rax, r10                     */
  0x4c, 0x29, 0xc8,                               /* sub rax, r9                      */
  0x4c, 0x39, 0xc0,                               /* cmp rax, r8                      */
  0x76, 0x27,                                     /* jbe room_made                    */
  0x4c, 0x89, 0xc8,                               /* mov rax, r9                      */
  0x31, 0xd2,                                     /* xor edx, edx                     */
  0x49, 0xf7, 0xf0,                               /* div r8                           */
  0x48, 0x8b, 0x84, 0x17, 0x80, 0x00,             /* mov rax, [rdi + rdx + 0x80]      */
  0x00, 0x00,
  0x48, 0xc1, 0xe8, 0x30,                         /* shr rax, 0x30                    */
  0x25, 0xf8, 0xff, 0x00, 0x00,                   /* and eax, 0xfff8                  */
  0x49, 0x01, 0xc1,                               /* add r9, rax                      */
  0x49, 0x83, 0xc3, 0x01,                         /* add r11, 0x1                     */
  0xeb, 0xd3,                                     /* jmp make_room                    */
  /* claim_lost: */
  0x49, 0x89, 0xc1,                               /* mov r9, rax                      */
  0xeb, 0xc8,                                     /* jmp drop_oldest                  */
  /* room_made: */
  0x4d, 0x85, 0xdb,                               /* test r11, r11                    */
  0x74, 0x0f,                                     /* je size                          */
  0x48, 0x89, 0xc8,                               /* mov rax, rcx                     */
  0xf0, 0x4c, 0x0f, 0xb1, 0x4f, 0x40,             /* lock cmpxchg [rdi + 0x40], r9    */
  0x75, 0xeb,                                     /* jne claim_lost                   */
  0x4c, 0x01, 0x5f, 0x10,                         /* add [rdi + 0x10], r11            */
  /* size: */
  0x4c, 0x89, 0xd1,                               /* mov rcx, r10                     */
  0x48, 0x29, 0xf1,                               /* sub rcx, rsi                     */
  /* copy: */
  0x48, 0x89, 0xf0,                               /* mov rax, rsi                     */
  0x31, 0xd2,                                     /* xor edx, edx                     */
  0x49, 0xf7, 0xf0,                               /* div r8                           */
  0x4d, 0x8d, 0x4f, 0x70,                         /* lea r9, [r15 + 0x70]             */
  0x4c, 0x89, 0xc0,                               /* mov rax, r8                      */
  0x48, 0x29, 0xd0,                               /* sub rax, rdx                     */
  0x48, 0x39, 0xc1,                               /* cmp rcx, rax                     */
  0x48, 0x0f, 0x42, 0xc1,                         /* cmovb rax, rcx                   */
  0x48, 0x8d, 0x94, 0x17, 0x80, 0x00,             /* lea rdx, [rdi + rdx + 0x80]      */
  0x00, 0x00,
  0x48, 0x29, 0xc1,                               /* sub rcx, rax                     */
  /* copy_first: */
  0x48, 0x85, 0xc0,                               /* test rax, rax                    */
  0x74, 0x14,                                     /* je copy_second                   */
  0x4d, 0x8b, 0x19,                               /* mov r11, [r9]                    */
  0x4c, 0x89, 0x1a,                               /* mov [rdx], r11                   */
  0x49, 0x83, 0xc1, 0x08,                         /* add r9, 0x8                      */
  0x48, 0x83, 0xc2, 0x08,                         /* add rdx, 0x8                     */
  0x48, 0x83, 0xe8, 0x08,                         /* sub rax, 0x8                     */
  0xeb, 0xe7,                                     /* jmp copy_first                   */
  /* copy_second: */
  0x48, 0x8d, 0x97, 0x80, 0x00, 0x00,             /* lea rdx, [rdi + 0x80]            */
  0x00,
  /* copy_second_loop: */
  0x48, 0x85, 0xc9,                               /* test rcx, rcx                    */
  0x74, 0x14,                                     /* je publish                       */
  0x4d, 0x8b, 0x19,                               /* mov r11, [r9]                    */
  0x4c, 0x89, 0x1a,                               /* mov [rdx], r11                   */
  0x49, 0x83, 0xc1, 0x08,                         /* add r9, 0x8                      */
  0x48, 0x83, 0xc2, 0x08,                         /* add rdx, 0x8                     */
  0x48, 0x83, 0xe9, 0x08,                         /* sub rcx, 0x8                     */
  0xeb, 0xe7,                                     /* jmp copy_second_loop             */
  /* publish: */
  0x4c, 0x89, 0x17,                               /* mov [rdi], r10                   */
  /* beach: */
  0x49, 0x8b, 0x47, 0x68,                         /* mov rax, [r15 + 0x68]            */
  0x04, 0x7f,                                     /* add al, 0x7f                     */
  0x9e,                                           /* sahf                             */
  0x4d, 0x8b, 0x5f, 0x60,                         /* mov r11, [r15 + 0x60]            */
  0x4d, 0x8b, 0x57, 0x58,                         /* mov r10, [r15 + 0x58]            */
  0x4d, 0x8b, 0x4f, 0x50,                         /* mov r9, [r15 + 0x50]             */
  0x4d, 0x8b, 0x47, 0x48,                         /* mov r8, [r15 + 0x48]             */
  0x49, 0x8b, 0x7f, 0x40,                         /* mov rdi, [r15 + 0x40]            */
  0x49, 0x8b, 0x77, 0x38,                         /* mov rsi, [r15 + 0x38]            */
  0x49, 0x8b, 0x57, 0x30,                         /* mov rdx, [r15 + 0x30]            */
  0x49, 0x8b, 0x4f, 0x28,                         /* mov rcx, [r15 + 0x28]            */
  0xc3,                                           /* ret                              */
};
const guint32 itrace_write_impl_size = sizeof (itrace_write_impl_code);

#elif defined (HAVE_ARM64)

static void
put_conditional_sample (GumStalkerIterator * iterator,
                        GumArm64Writer * cw,
                        ITraceProbe * site)
{
  arm64_reg scratch = pick_scratch_register (site);
  gconstpointer mismatch = cw->code + 1;
  gconstpointer done = cw->code + 2;

  gum_arm64_writer_put_str_reg_reg_offset_mode (cw, scratch, ARM64_REG_SP, -(16 + RED_ZONE_SIZE), GUM_INDEX_PRE_ADJUST);
  for (guint32 i = 0; i != site->num_conditions; i++)
  {
    const ITraceSampleCondition * condition = &site->conditions[i];
    gum_arm64_writer_put_ldr_reg_u64 (cw, scratch, condition->value);
    gum_arm64_writer_put_sub_reg_reg_reg (cw, scratch, register_from_index (condition->reg_index), scratch);
    gum_arm64_writer_put_cbnz_reg_label (cw, scratch, mismatch);
  }

  gum_arm64_writer_put_ldr_reg_reg_offset_mode (cw, scratch, ARM64_REG_SP, 16 + RED_ZONE_SIZE, GUM_INDEX_POST_ADJUST);
  gum_stalker_iterator_put_callout (iterator, on_memory_sample_hit, site, (GDestroyNotify) free_probe);
  gum_arm64_writer_put_b_label (cw, done);

  gum_arm64_writer_put_label (cw, mismatch);
  gum_arm64_writer_put_ldr_reg_reg_offset_mode (cw, scratch, ARM64_REG_SP, 16 + RED_ZONE_SIZE, GUM_INDEX_POST_ADJUST);

  gum_arm64_writer_put_label (cw, done);
}

static arm64_reg
pick_scratch_register (const ITraceProbe * site)
{
  const arm64_reg candidates[] = { ARM64_REG_X16, ARM64_REG_X17, ARM64_REG_X15, ARM64_REG_X14, ARM64_REG_X13 };
  guint i = 0;

  while (condition_uses_register (site, candidates[i]))
    i++;

  return candidates[i];
}

static gboolean
condition_uses_register (const ITraceProbe * site,
                         arm64_reg reg)
{
  for (guint32 i = 0; i != site->num_conditions; i++)
  {
    if (register_from_index (site->conditions[i].reg_index) == reg)
      return TRUE;
  }

  return FALSE;
}

static arm64_reg
register_from_index (guint32 index)
{
  if (index == 32)
    return ARM64_REG_FP;
  if (index == 33)
    return ARM64_REG_LR;
  return ARM64_REG_X0 + (index - 3);
}

static arm64_reg
capstone_register_from_index (guint32 index)
{
  if (index == 1)
    return ARM64_REG_SP;
  if (index == 2)
    return ARM64_REG_NZCV;
  return register_from_index (index);
}

static arm64_reg
register_to_full_size_register (arm64_reg reg)
{
  switch (reg)
  {
    case ARM64_REG_SP:
    case ARM64_REG_FP:
    case ARM64_REG_LR:
    case ARM64_REG_NZCV:
    case ARM64_REG_XZR:
    case ARM64_REG_WZR:
      return reg;
    default:
      break;
  }

  if (reg >= ARM64_REG_X0 && reg <= ARM64_REG_X28)
    return reg;
  if (reg >= ARM64_REG_W0 && reg <= ARM64_REG_W28)
    return ARM64_REG_X0 + (reg - ARM64_REG_W0);
  if (reg == ARM64_REG_W29)
    return ARM64_REG_FP;
  if (reg == ARM64_REG_W30)
    return ARM64_REG_LR;

  if (reg >= ARM64_REG_Q0 && reg <= ARM64_REG_Q31)
    return reg;
  if (reg >= ARM64_REG_V0 && reg <= ARM64_REG_V31)
    return ARM64_REG_Q0 + (reg - ARM64_REG_V0);
  if (reg >= ARM64_REG_D0 && reg <= ARM64_REG_D31)
    return ARM64_REG_Q0 + (reg - ARM64_REG_D0);
  if (reg >= ARM64_REG_S0 && reg <= ARM64_REG_S31)
    return ARM64_REG_Q0 + (reg - ARM64_REG_S0);
  if (reg >= ARM64_REG_H0 && reg <= ARM64_REG_H31)
    return ARM64_REG_Q0 + (reg - ARM64_REG_H0);
  if (reg >= ARM64_REG_B0 && reg <= ARM64_REG_B31)
    return ARM64_REG_Q0 + (reg - ARM64_REG_B0);

  return reg;
}

static void
put_register_writes (GumStalkerIterator * iterator,
                     GumArm64Writer * cw,
                     ITraceSession * session,
                     const uint16_t * regs,
                     uint8_t num_regs,
                     guint32 block_offset,
                     guint * log_buf_offset,
                     GArray * writes)
{
  arm64_reg session_reg = gum_stalker_iterator_get_user_data_reg (iterator);

  for (uint8_t i = 0; i != num_regs; i++)
  {
    arm64_reg reg = regs[i];

    guint cpu_reg_index;
    arm64_reg source_reg;
    gsize size;
    arm64_reg temp_reg = ARM64_REG_INVALID;

    if (reg == ARM64_REG_SP)
    {
      temp_reg = ARM64_REG_X0;

      cpu_reg_index = 1;
      source_reg = temp_reg;
      size = 8;
    }
    else if (reg >= ARM64_REG_X0 && reg <= ARM64_REG_X28)
    {
      cpu_reg_index = 3 + (reg - ARM64_REG_X0);
      source_reg = reg;
      size = 8;
    }
    else if (reg == ARM64_REG_FP)
    {
      cpu_reg_index = 32;
      source_reg = reg;
      size = 8;
    }
    else if (reg == ARM64_REG_LR)
    {
      cpu_reg_index = 33;
      source_reg = reg;
      size = 8;
    }
    else if (reg >= ARM64_REG_Q0 && reg <= ARM64_REG_Q31)
    {
      cpu_reg_index = 34 + (reg - ARM64_REG_Q0);
      source_reg = reg;
      size = 16;
    }
    else if (reg == ARM64_REG_NZCV)
    {
      temp_reg = ARM64_REG_X0;

      cpu_reg_index = 2;
      source_reg = temp_reg;
      size = 8;
    }
    else if (reg == ARM64_REG_XZR || reg == ARM64_REG_WZR)
    {
      continue;
    }
    else
    {
      panic (session, "Unhandled register: %s", cs_reg_name (gum_stalker_iterator_get_capstone (iterator), reg));
      while (TRUE)
        ;
    }

    if (temp_reg != ARM64_REG_INVALID)
      gum_arm64_writer_put_str_reg_reg_offset (cw, temp_reg, session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs));

    if (reg == ARM64_REG_SP)
      gum_arm64_writer_put_mov_reg_reg (cw, temp_reg, ARM64_REG_SP);
    else if (reg == ARM64_REG_NZCV)
      gum_arm64_writer_put_mov_reg_nzcv (cw, temp_reg);

    emit_log_buf_store (cw, source_reg, size, session_reg, G_STRUCT_OFFSET (ITraceSession, log_buf) + *log_buf_offset);

    ITraceBlockWrite write = { block_offset, cpu_reg_index };
    g_array_append_val (writes, write);

    *log_buf_offset += size;

    if (temp_reg != ARM64_REG_INVALID)
      gum_arm64_writer_put_ldr_reg_reg_offset (cw, temp_reg, session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs));
  }
}

const guint32 itrace_write_impl_code[] = {
  0xa9028780,                                     /* stp x0, x1, [x28, 0x28]     */
  0xa9038f82,                                     /* stp x2, x3, [x28, 0x38]     */
  0xa9049784,                                     /* stp x4, x5, [x28, 0x48]     */
  0xa9059f86,                                     /* stp x6, x7, [x28, 0x58]     */
  0xd53b4207,                                     /* mrs x7, nzcv                */
  0xf9003787,                                     /* str x7, [x28, 0x68]         */
  0xf9400380,                                     /* ldr x0, [x28]               */
  0xf9400781,                                     /* ldr x1, [x28, 0x8]          */
  0xf9400002,                                     /* ldr x2, [x0]                */
  0xf9401403,                                     /* ldr x3, [x0, 0x28]          */
  0x91010004,                                     /* add x4, x0, 0x40            */
  0xc8dffc84,                                     /* ldar x4, [x4]               */
  0xb9403805,                                     /* ldr w5, [x0, 0x38]          */
  0x8b010047,                                     /* add x7, x2, x1              */
  0x710004bf,                                     /* cmp w5, 0x1                 */
  0x54000260,                                     /* b.eq drop_oldest            */
  0x54000108,                                     /* b.hi wait                   */
  0xcb0400e5,                                     /* sub x5, x7, x4              */
  0xeb0300bf,                                     /* cmp x5, x3                  */
  0x540005a9,                                     /* b.ls copy                   */
  /* lose: */
  0xf9400805,                                     /* ldr x5, [x0, 0x10]          */
  0x910004a5,                                     /* add x5, x5, 0x1             */
  0xf9000805,                                     /* str x5, [x0, 0x10]          */
  0x1400003e,                                     /* b beach                     */
  /* wait: */
  0xd2c00106,                                     /* mov x6, 0x800000000         */
  /* wait_for_room: */
  0xcb0400e5,                                     /* sub x5, x7, x4              */
  0xeb0300bf,                                     /* cmp x5, x3                  */
  0x540004a9,                                     /* b.ls copy                   */
  0x91010004,                                     /* add x4, x0, 0x40            */
  0xc8dffc84,                                     /* ldar x4, [x4]               */
  0xf10004c6,                                     /* subs x6, x6, 0x1            */
  0x54ffff41,                                     /* b.ne wait_for_room          */
  0xb900381f,                                     /* str wzr, [x0, 0x38]         */
  0x17fffff3,                                     /* b lose                      */
  /* drop_oldest: */
  0xaa0403e6,                                     /* mov x6, x4                  */
  0xd280001b,                                     /* mov x27, 0x0                */
  /* make_room: */
  0xcb0400e5,                                     /* sub x5, x7, x4              */
  0xeb0300bf,                                     /* cmp x5, x3                  */
  0x540001c9,                                     /* b.ls room_made              */
  0x9ac30885,                                     /* udiv x5, x4, x3             */
  0x9b0390a5,                                     /* msub x5, x5, x3, x4         */
  0x8b050005,                                     /* add x5, x0, x5              */
  0xf94040a5,                                     /* ldr x5, [x5, 0x80]          */
  0xd370fca5,                                     /* lsr x5, x5, 48              */
  0x927d30a5,                                     /* and x5, x5, 0xfff8          */
  0x8b050084,                                     /* add x4, x4, x5              */
  0x9100077b,                                     /* add x27, x27, 0x1           */
  0x17fffff5,                                     /* b make_room                 */
  /* claim_lost: */
  0xd5033f5f,                                     /* clrex                       */
  0xaa0103e4,                                     /* mov x4, x1                  */
  0xcb0200e1,                                     /* sub x1, x7, x2              */
  0x17ffffef,                                     /* b drop_oldest               */
  /* room_made: */
  0xb400019b,                                     /* cbz x27, copy               */
  0x91010005,                                     /* add x5, x0, 0x40            */
  /* claim: */
  0xc85ffca1,                                     /* ldaxr x1, [x5]              */
  0xeb06003f,                                     /* cmp x1, x6                  */
  0x54ffff01,                                     /* b.ne claim_lost             */
  0xc801fca4,                                     /* stlxr w1, x4, [x5]          */
  0x35ffff81,                                     /* cbnz w1, claim              */
  0xd5033bbf,                                     /* dmb ish                     */
  0xf9400805,                                     /* ldr x5, [x0, 0x10]          */
  0x8b1b00a5,                                     /* add x5, x5, x27             */
  0xf9000805,                                     /* str x5, [x0, 0x10]          */
  0xcb0200e1,                                     /* sub x1, x7, x2              */
  /* copy: */
  0x9ac30845,                                     /* udiv x5, x2, x3             */
  0x9b0388a5,                                     /* msub x5, x5, x3, x2         */
  0x9101c384,                                     /* add x4, x28, 0x70           */
  0xcb050066,                                     /* sub x6, x3, x5              */
  0xeb06003f,                                     /* cmp x1, x6                  */
  0x9a869026,                                     /* csel x6, x1, x6, ls         */
  0x8b050005,                                     /* add x5, x0, x5              */
  0x910200a5,                                     /* add x5, x5, 0x80            */
  /* copy_first: */
  0xb40000c6,                                     /* cbz x6, copy_second         */
  0xf840849b,                                     /* ldr x27, [x4], 0x8          */
  0xf80084bb,                                     /* str x27, [x5], 0x8          */
  0xd10020c6,                                     /* sub x6, x6, 0x8             */
  0xd1002021,                                     /* sub x1, x1, 0x8             */
  0x17fffffb,                                     /* b copy_first                */
  /* copy_second: */
  0x91020005,                                     /* add x5, x0, 0x80            */
  /* copy_second_loop: */
  0xb40000a1,                                     /* cbz x1, publish             */
  0xf840849b,                                     /* ldr x27, [x4], 0x8          */
  0xf80084bb,                                     /* str x27, [x5], 0x8          */
  0xd1002021,                                     /* sub x1, x1, 0x8             */
  0x17fffffc,                                     /* b copy_second_loop          */
  /* publish: */
  0xc89ffc07,                                     /* stlr x7, [x0]               */
  /* beach: */
  0xf9403787,                                     /* ldr x7, [x28, 0x68]         */
  0xd51b4207,                                     /* msr nzcv, x7                */
  0xa9459f86,                                     /* ldp x6, x7, [x28, 0x58]     */
  0xa9449784,                                     /* ldp x4, x5, [x28, 0x48]     */
  0xa9438f82,                                     /* ldp x2, x3, [x28, 0x38]     */
  0xa9428780,                                     /* ldp x0, x1, [x28, 0x28]     */
  0xd65f03c0,                                     /* ret                         */
};
const guint32 itrace_write_impl_size = sizeof (itrace_write_impl_code);

static void
emit_log_buf_store (GumArm64Writer * cw,
                    arm64_reg source_reg,
                    gsize size,
                    arm64_reg session_reg,
                    gsize offset)
{
  if (offset % size == 0)
  {
    gum_arm64_writer_put_str_reg_reg_offset (cw, source_reg, session_reg, offset);
    return;
  }

  gum_arm64_writer_put_str_reg_reg_offset (cw, ARM64_REG_X0, session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs));
  gum_arm64_writer_put_ldr_reg_u64 (cw, ARM64_REG_X0, offset);
  gum_arm64_writer_put_add_reg_reg_reg (cw, ARM64_REG_X0, session_reg, ARM64_REG_X0);
  gum_arm64_writer_put_str_reg_reg_offset (cw, source_reg, ARM64_REG_X0, 0);
  gum_arm64_writer_put_ldr_reg_reg_offset (cw, ARM64_REG_X0, session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs));
}

#endif

static guint8 *
begin_event (ITraceSession * session,
             guint32 type,
             gsize payload_size)
{
  ITraceRegion * region = session->region;

  g_mutex_lock (&region->event_lock);

  GArray * event = region->event_buf;
  g_array_set_size (event, ITRACE_EVENT_POSITION_SIZE + ITRACE_EVENT_SIZE (payload_size));

  guint8 * p = (guint8 *) event->data;
  memset (p, 0, event->len);
  guint64 position = *(volatile guint64 *) &region->buffer->tail;
  memcpy (p, &position, 8);
  p += ITRACE_EVENT_POSITION_SIZE;
  memcpy (p + 8, &type, 4);
  guint32 ps = (guint32) payload_size;
  memcpy (p + 12, &ps, 4);

  return p + ITRACE_EVENT_HEADER_SIZE;
}

static void
end_event (ITraceSession * session)
{
  ITraceRegion * region = session->region;
  GArray * event = region->event_buf;

  flush_waiting_events (region);

  if (region->waiting_events->len != 0 ||
      !write_event (region->buffer, (const guint8 *) event->data, event->len))
  {
    g_array_append_vals (region->waiting_events, event->data, event->len);
    region->buffer->events_waiting++;
  }

  g_mutex_unlock (&region->event_lock);
}

static void
emit_event (ITraceSession * session,
            guint32 type,
            const guint8 * payload,
            gsize payload_size)
{
  guint8 * p = begin_event (session, type, payload_size);
  memcpy (p, payload, payload_size);

  end_event (session);
}

static void
write_reg_spec (guint8 ** p,
                const gchar * name,
                guint8 reg_size)
{
  guint8 name_len = (guint8) strlen (name);

  *(*p)++ = name_len;
  memcpy (*p, name, name_len);
  memset (*p + name_len, 0, 6 - name_len);
  *p += 6;
  *(*p)++ = reg_size;
}

#if defined (HAVE_ARM64)

static void
format_reg_name (gchar * name,
                 gchar prefix,
                 guint index)
{
  name[0] = prefix;
  if (index < 10)
  {
    name[1] = '0' + index;
    name[2] = '\\0';
  }
  else
  {
    name[1] = '0' + (index / 10);
    name[2] = '0' + (index % 10);
    name[3] = '\\0';
  }
}

#endif

static void
flush_waiting_events (ITraceRegion * region)
{
  GArray * waiting = region->waiting_events;
  guint num_bytes_written = 0;
  guint num_events_written = 0;

  while (num_bytes_written != waiting->len)
  {
    const guint8 * event = (const guint8 *) waiting->data + num_bytes_written;
    guint32 payload_size;
    memcpy (&payload_size, event + ITRACE_EVENT_POSITION_SIZE + 12, 4);
    gsize event_size = ITRACE_EVENT_POSITION_SIZE + ITRACE_EVENT_SIZE (payload_size);
    if (!write_event (region->buffer, event, event_size))
      break;
    num_bytes_written += event_size;
    num_events_written++;
  }

  if (num_bytes_written != 0)
  {
    g_array_remove_range (waiting, 0, num_bytes_written);
    region->buffer->events_waiting -= num_events_written;
  }
}

static gboolean
write_event (ITraceBuffer * buffer,
             const guint8 * event,
             gsize size)
{
  guint64 tail = buffer->event_tail;

  guint64 head = *(volatile guint64 *) &buffer->event_head;
  memory_barrier ();

  if (tail + size - head > buffer->event_capacity)
    return FALSE;

  copy_into_ring (buffer->data + buffer->capacity, buffer->event_capacity, tail, event, size);

  memory_barrier ();
  *(volatile guint64 *) &buffer->event_tail = tail + size;

  return TRUE;
}

static void
write_record (ITraceBuffer * buffer,
              const guint8 * record,
              gsize size)
{
  guint64 tail = buffer->tail;
  guint64 head = *(volatile guint64 *) &buffer->head;
  memory_barrier ();
  guint64 new_tail = tail + size;

  switch (buffer->overrun)
  {
    case ITRACE_OVERRUN_DROP_NEWEST:
      if (new_tail - head > buffer->capacity)
      {
        buffer->lost++;
        return;
      }
      break;
    case ITRACE_OVERRUN_DROP_OLDEST:
      discard_oldest_records (buffer, head, new_tail);
      break;
    case ITRACE_OVERRUN_WAIT:
      if (!wait_for_room (buffer, head, new_tail))
      {
        buffer->lost++;
        return;
      }
      break;
  }

  copy_into_ring (buffer->data, buffer->capacity, tail, record, size);

  memory_barrier ();
  *(volatile guint64 *) &buffer->tail = new_tail;
}

static void
discard_oldest_records (ITraceBuffer * buffer,
                        guint64 head,
                        guint64 new_tail)
{
  guint64 end;
  guint64 num_discarded;

  do
  {
    end = head;
    num_discarded = 0;

    while (new_tail - end > buffer->capacity)
    {
      guint64 header;
      memcpy (&header, buffer->data + end % buffer->capacity, 8);
      end += (header >> ITRACE_RECORD_SIZE_SHIFT) & ITRACE_RECORD_SIZE_MASK;
      num_discarded++;
    }

    if (num_discarded == 0)
      return;
  }
  while (!claim_records (buffer, &head, end));

  buffer->lost += num_discarded;
  memory_barrier ();
}

static gboolean
claim_records (ITraceBuffer * buffer,
               guint64 * head,
               guint64 end)
{
  return __atomic_compare_exchange_n (&buffer->head, head, end, FALSE, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
}

static gboolean
wait_for_room (ITraceBuffer * buffer,
               guint64 head,
               guint64 new_tail)
{
  guint64 patience = ITRACE_WAIT_PATIENCE;

  while (new_tail - head > buffer->capacity)
  {
    head = *(volatile guint64 *) &buffer->head;

    if (--patience == 0)
    {
      buffer->overrun = ITRACE_OVERRUN_DROP_NEWEST;
      return FALSE;
    }
  }

  return TRUE;
}

static void
copy_into_ring (guint8 * ring,
                guint64 capacity,
                guint64 position,
                const guint8 * data,
                gsize size)
{
  guint64 offset = position % capacity;
  gsize first_part = MIN (size, capacity - offset);

  memcpy (ring + offset, data, first_part);
  memcpy (ring, data + first_part, size - first_part);
}
`;
