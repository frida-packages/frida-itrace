export const code = `#line 2 "backend.ts"
#include <string.h>
#include <gum/gummodulemap.h>
#include <gum/gumstalker.h>

#if defined (HAVE_I386) && GLIB_SIZEOF_VOID_P == 8

# define RED_ZONE_SIZE 128

# define SESSION_BASE_REG X86_REG_R15
# define SESSION_BASE_GUM_REG GUM_X86_R15

/* x86_64 TSO makes a compiler barrier sufficient */
# define memory_barrier() __asm__ volatile ("")

#elif defined (HAVE_ARM64)

# define RED_ZONE_SIZE 128

# define SESSION_BASE_REG ARM64_REG_X28

/* dmb ish — full barrier, inner shareable domain */
# define memory_barrier() __asm__ volatile (".int 0xd5033bbf")

#else
# error "Unsupported architecture"
#endif

#define ITRACE_EVENT_COMPILE 1
#define ITRACE_EVENT_START   2
#define ITRACE_EVENT_END     3
#define ITRACE_EVENT_PANIC   4

#define ITRACE_EVENT_POSITION_SIZE 8
#define ITRACE_EVENT_HEADER_SIZE 16
#define ITRACE_EVENT_SIZE(payload_size) (ITRACE_EVENT_HEADER_SIZE + (((payload_size) + 7) & ~(gsize) 7))

#define ITRACE_RECORD_SIZE_SHIFT 48
#define ITRACE_BLOCK_ADDRESS_MASK (((guint64) 1 << ITRACE_RECORD_SIZE_SHIFT) - 1)

#define ITRACE_SPILL_SLOT_COUNT 9
#define ITRACE_LOG_BUF_CAPACITY 2048

typedef enum _ITraceState ITraceState;
typedef enum _ITraceTerminator ITraceTerminator;
typedef struct _ITraceRegion ITraceRegion;
typedef struct _ITraceSession ITraceSession;
typedef struct _ITraceBuffer ITraceBuffer;
typedef struct _ITraceBlockWrite ITraceBlockWrite;

enum _ITraceState
{
  ITRACE_STATE_CREATED,
  ITRACE_STATE_STARTING,
  ITRACE_STATE_STARTED,
  ITRACE_STATE_ENDED,
};

enum _ITraceTerminator
{
  ITRACE_TERMINATOR_OTHER,
  ITRACE_TERMINATOR_CALL,
  ITRACE_TERMINATOR_RETURN,
  ITRACE_TERMINATOR_JUMP,
};

struct _ITraceBuffer
{
  guint64 tail;
  guint64 oldest;
  guint64 lost;
  guint64 event_tail;
  guint64 events_waiting;
  guint64 capacity;
  guint64 event_capacity;
  guint32 overrun;
  guint32 reserved0;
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
  GumModuleMap * modules;
  GumAddress write_impl;
};

extern void on_end (ITraceSession * session);
extern int munmap (void * address, gsize size);

static void on_first_block_hit (GumCpuContext * cpu_context, gpointer user_data);
static void on_end_instruction_hit (GumCpuContext * cpu_context, gpointer user_data);
static gboolean ends_block (csh capstone, const cs_insn * insn);
static ITraceTerminator classify_terminator (csh capstone, const cs_insn * insn);

#if defined (HAVE_I386)

static x86_reg register_to_full_size_register (x86_reg reg);
static void emit_buffer_write_impl (GumX86Writer * cw);

#elif defined (HAVE_ARM64)

static arm64_reg register_to_full_size_register (arm64_reg reg);
static void emit_buffer_write_impl (GumArm64Writer * cw);
static void emit_log_buf_store (GumArm64Writer * cw, arm64_reg source_reg, gsize size, arm64_reg session_reg, gsize offset);

#endif

static guint8 * begin_event (ITraceSession * session, guint32 type, gsize payload_size);
static void end_event (ITraceSession * session);
static void emit_event (ITraceSession * session, guint32 type, const guint8 * payload, gsize payload_size);
static void write_reg_spec (guint8 ** p, const gchar * name, guint8 reg_size);
static void format_reg_name (gchar * name, gchar prefix, guint index);
static void flush_waiting_events (ITraceRegion * region);
static gboolean write_event (ITraceBuffer * buffer, const guint8 * event, gsize size);
static void copy_into_ring (guint8 * ring, guint64 capacity, guint64 position, const guint8 * data, gsize size);

static void panic (ITraceSession * session, const char * format, ...);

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
                    GumAddress end_address)
{
  ITraceSession * session = g_new0 (ITraceSession, 1);

  session->buffer = region->buffer;
  session->state = ITRACE_STATE_CREATED;
  session->region = region;
  session->end_address = end_address;
  session->modules = gum_module_map_new ();

  return session;
}

void
itrace_session_free (ITraceSession * session)
{
  g_object_unref (session->modules);
  g_free (session);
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
  GumAddress block_address = 0;
#if defined (HAVE_I386)
  guint log_buf_offset = 8;
#else
  guint log_buf_offset = 16;
#endif

  GArray * writes = g_array_new (FALSE, FALSE, sizeof (ITraceBlockWrite));

  cs_insn * insn;
  while (gum_stalker_iterator_next (iterator, &insn))
  {
    num_instructions++;

    gboolean is_first_in_block = num_instructions == 1;
    gboolean is_last_in_block = ends_block (capstone, insn);

    if (is_first_in_block)
      block_address = insn->address;

    if (session->state == ITRACE_STATE_CREATED)
    {
      session->state = ITRACE_STATE_STARTING;
      gum_stalker_iterator_put_callout (iterator, on_first_block_hit, session, NULL);
    }

    if (session->end_address == insn->address)
    {
      gum_stalker_iterator_put_callout (iterator, on_end_instruction_hit, session, NULL);
    }

    cs_regs regs_read, regs_written;
    uint8_t num_regs_read, num_regs_written;
    cs_regs_access (capstone, insn, regs_read, &num_regs_read, regs_written, &num_regs_written);
    for (uint8_t i = 0; i != num_regs_written; i++)
      regs_written[i] = register_to_full_size_register (regs_written[i]);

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

      gum_x86_writer_put_mov_reg_address (cw, GUM_X86_RAX,
          ((guint64) log_buf_offset << ITRACE_RECORD_SIZE_SHIFT) | (block_address & ITRACE_BLOCK_ADDRESS_MASK));
      gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum,
          G_STRUCT_OFFSET (ITraceSession, log_buf), GUM_X86_RAX);

      gum_x86_writer_put_mov_reg_address (cw, GUM_X86_RAX, (GumAddress) log_buf_offset);
      gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum,
          G_STRUCT_OFFSET (ITraceSession, pending_size), GUM_X86_RAX);

      if (session->write_impl == 0)
      {
        gconstpointer after_write_impl = cw->code + 1;

        gum_x86_writer_put_jmp_near_label (cw, after_write_impl);

        session->write_impl = cw->pc;
        emit_buffer_write_impl (cw);

        gum_x86_writer_put_label (cw, after_write_impl);
      }

      gum_x86_writer_put_lea_reg_reg_offset (cw, GUM_X86_RSP,
          GUM_X86_RSP, -RED_ZONE_SIZE);
      gum_x86_writer_put_call_address (cw, session->write_impl);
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

    if (is_first_in_block)
    {
      gum_arm64_writer_put_str_reg_reg_offset (cw, ARM64_REG_LR, session_reg, G_STRUCT_OFFSET (ITraceSession, log_buf) + 8);
      ITraceBlockWrite lr_write = { insn->address - block_address, 33 };
      g_array_append_val (writes, lr_write);
    }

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
      gum_arm64_writer_put_ldr_reg_address (cw, ARM64_REG_X27,
          ((guint64) log_buf_offset << ITRACE_RECORD_SIZE_SHIFT) | (block_address & ITRACE_BLOCK_ADDRESS_MASK));
      gum_arm64_writer_put_str_reg_reg_offset (cw, ARM64_REG_X27, session_reg, G_STRUCT_OFFSET (ITraceSession, log_buf));
      gum_arm64_writer_put_ldr_reg_u64 (cw, ARM64_REG_X27, log_buf_offset);
      gum_arm64_writer_put_str_reg_reg_offset (cw, ARM64_REG_X27, session_reg, G_STRUCT_OFFSET (ITraceSession, pending_size));

      if (session->write_impl == 0 ||
          !gum_arm64_writer_can_branch_directly_between (cw, cw->pc, session->write_impl))
      {
        gconstpointer after_write_impl = cw->code + 1;

        gum_arm64_writer_put_b_label (cw, after_write_impl);

        session->write_impl = cw->pc;
        emit_buffer_write_impl (cw);

        gum_arm64_writer_put_label (cw, after_write_impl);
      }

      gum_arm64_writer_put_bl_imm (cw, session->write_impl);

      gum_arm64_writer_put_ldp_reg_reg_reg_offset (cw, ARM64_REG_X27, ARM64_REG_LR,
          session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs), GUM_INDEX_SIGNED_OFFSET);

      if (spill_base)
      {
        gum_arm64_writer_put_ldr_reg_reg_offset (cw, SESSION_BASE_REG, SESSION_BASE_REG,
            G_STRUCT_OFFSET (ITraceSession, saved_base));
      }
    }
#endif

    gum_stalker_iterator_keep (iterator);

    if (is_last_in_block)
      continue;

    guint block_offset = (insn->address + insn->size) - block_address;

#if defined (HAVE_I386)
    for (uint8_t i = 0; i != num_regs_written; i++)
    {
      x86_reg reg = regs_written[i];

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

      gsize offset = G_STRUCT_OFFSET (ITraceSession, log_buf) + log_buf_offset;
      gum_x86_writer_put_mov_reg_offset_ptr_reg (cw, session_gum, offset, gum_x86_reg_from_capstone (reg));

      ITraceBlockWrite write = { block_offset, cpu_reg_index };
      g_array_append_val (writes, write);

      log_buf_offset += 8;
    }
#else
    for (uint8_t i = 0; i != num_regs_written; i++)
    {
      arm64_reg reg = regs_written[i];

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
        panic (session, "Unhandled register: %s", cs_reg_name (capstone, reg));
        while (TRUE)
          ;
      }

      if (temp_reg != ARM64_REG_INVALID)
        gum_arm64_writer_put_str_reg_reg_offset (cw, temp_reg, session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs));

      if (reg == ARM64_REG_SP)
        gum_arm64_writer_put_mov_reg_reg (cw, temp_reg, ARM64_REG_SP);
      else if (reg == ARM64_REG_NZCV)
        gum_arm64_writer_put_mov_reg_nzcv (cw, temp_reg);

      emit_log_buf_store (cw, source_reg, size, session_reg, G_STRUCT_OFFSET (ITraceSession, log_buf) + log_buf_offset);

      ITraceBlockWrite write = { block_offset, cpu_reg_index };
      g_array_append_val (writes, write);

      log_buf_offset += size;

      if (temp_reg != ARM64_REG_INVALID)
        gum_arm64_writer_put_ldr_reg_reg_offset (cw, temp_reg, session_reg, G_STRUCT_OFFSET (ITraceSession, saved_regs));
    }
#endif
  }

  guint32 block_size = (insn->address + insn->size) - block_address;
  guint16 terminator = classify_terminator (capstone, insn);
#if defined (HAVE_I386)
  guint32 compiled_code_size = gum_x86_writer_offset (cw);
#else
  guint32 compiled_code_size = gum_arm64_writer_offset (cw);
#endif
  GumAddress compiled_address = cw->pc - compiled_code_size;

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

  gsize writes_size = writes->len * sizeof (ITraceBlockWrite);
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
  guint32 record_size = log_buf_offset;
  memcpy (p, &record_size, 4); p += 4;
  guint16 nw = (guint16) writes->len;
  memcpy (p, &nw, 2); p += 2;
  memcpy (p, &name_size, 2); p += 2;
  memcpy (p, &compiled_address, 8); p += 8;
  memcpy (p, &compiled_code_size, 4); p += 4;
  memcpy (p, &module_base, 8); p += 8;
  memcpy (p, &module_path_size, 2); p += 2;
  memcpy (p, &terminator, 2); p += 2;

  memcpy (p, writes->data, writes_size); p += writes_size;

  memcpy (p, name_buf, name_size); p += name_size;
  if (module_path_size > 0)
  {
    memcpy (p, module_path, module_path_size);
    p += module_path_size;
  }

  memcpy (p, (const guint8 *) (gsize) block_address, block_size);

  end_event (session);

  g_array_free (writes, TRUE);
  g_free (name_buf);
}

static void
on_first_block_hit (GumCpuContext * cpu_context,
                    gpointer user_data)
{
  ITraceSession * session = user_data;

  if (session->state != ITRACE_STATE_STARTING)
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

#if defined (HAVE_I386)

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
emit_buffer_write_impl (GumX86Writer * cw)
{
  static const guint8 write_impl[] = {
    0x49, 0x89, 0x4f, 0x28,             /* mov [r15 + 0x28], rcx            */
    0x49, 0x89, 0x57, 0x30,             /* mov [r15 + 0x30], rdx            */
    0x49, 0x89, 0x77, 0x38,             /* mov [r15 + 0x38], rsi            */
    0x49, 0x89, 0x7f, 0x40,             /* mov [r15 + 0x40], rdi            */
    0x4d, 0x89, 0x47, 0x48,             /* mov [r15 + 0x48], r8             */
    0x4d, 0x89, 0x4f, 0x50,             /* mov [r15 + 0x50], r9             */
    0x4d, 0x89, 0x57, 0x58,             /* mov [r15 + 0x58], r10            */
    0x4d, 0x89, 0x5f, 0x60,             /* mov [r15 + 0x60], r11            */
    0x9f,                               /* lahf                             */
    0x0f, 0x90, 0xc0,                   /* seto al                          */
    0x49, 0x89, 0x47, 0x68,             /* mov [r15 + 0x68], rax            */
    0x49, 0x8b, 0x3f,                   /* mov rdi, [r15]                   */
    0x49, 0x8b, 0x4f, 0x08,             /* mov rcx, [r15 + 0x8]             */
    0x48, 0x8b, 0x37,                   /* mov rsi, [rdi]                   */
    0x4c, 0x8b, 0x47, 0x28,             /* mov r8, [rdi + 0x28]             */
    0x4c, 0x8b, 0x4f, 0x40,             /* mov r9, [rdi + 0x40]             */
    0x4c, 0x8d, 0x14, 0x0e,             /* lea r10, [rsi + rcx]             */
    0x83, 0x7f, 0x38, 0x00,             /* cmp dword [rdi + 0x38], 0x0      */
    0x0f, 0x85, 0x19, 0x00, 0x00, 0x00, /* jne drop_oldest                  */
    0x4c, 0x89, 0xd0,                   /* mov rax, r10                     */
    0x4c, 0x29, 0xc8,                   /* sub rax, r9                      */
    0x4c, 0x39, 0xc0,                   /* cmp rax, r8                      */
    0x0f, 0x86, 0x4b, 0x00, 0x00, 0x00, /* jbe copy                         */
    0x48, 0x83, 0x47, 0x10, 0x01,       /* add [rdi + 0x10], 0x1            */
    0xe9, 0xa9, 0x00, 0x00, 0x00,       /* jmp beach                        */
    /* drop_oldest: */
    0x48, 0x8b, 0x47, 0x08,             /* mov rax, [rdi + 0x8]             */
    0x4c, 0x39, 0xc8,                   /* cmp rax, r9                      */
    0x4c, 0x0f, 0x47, 0xc8,             /* cmova r9, rax                    */
    /* make_room: */
    0x4c, 0x89, 0xd0,                   /* mov rax, r10                     */
    0x4c, 0x29, 0xc8,                   /* sub rax, r9                      */
    0x4c, 0x39, 0xc0,                   /* cmp rax, r8                      */
    0x0f, 0x86, 0x23, 0x00, 0x00, 0x00, /* jbe room_made                    */
    0x4c, 0x89, 0xc8,                   /* mov rax, r9                      */
    0x31, 0xd2,                         /* xor edx, edx                     */
    0x49, 0xf7, 0xf0,                   /* div r8                           */
    0x48, 0x8b, 0x84, 0x17, 0x80, 0x00, /* mov rax, [rdi + rdx + 0x80]      */
    0x00, 0x00,
    0x48, 0xc1, 0xe8, 0x30,             /* shr rax, 0x30                    */
    0x25, 0xf8, 0xff, 0x00, 0x00,       /* and eax, 0xfff8                  */
    0x49, 0x01, 0xc1,                   /* add r9, rax                      */
    0x48, 0x83, 0x47, 0x10, 0x01,       /* add [rdi + 0x10], 0x1            */
    0xeb, 0xce,                         /* jmp make_room                    */
    /* room_made: */
    0x4c, 0x89, 0x4f, 0x08,             /* mov [rdi + 0x8], r9              */
    /* copy: */
    0x48, 0x89, 0xf0,                   /* mov rax, rsi                     */
    0x31, 0xd2,                         /* xor edx, edx                     */
    0x49, 0xf7, 0xf0,                   /* div r8                           */
    0x4d, 0x8d, 0x4f, 0x70,             /* lea r9, [r15 + 0x70]             */
    0x4c, 0x89, 0xc0,                   /* mov rax, r8                      */
    0x48, 0x29, 0xd0,                   /* sub rax, rdx                     */
    0x48, 0x39, 0xc1,                   /* cmp rcx, rax                     */
    0x48, 0x0f, 0x42, 0xc1,             /* cmovb rax, rcx                   */
    0x48, 0x8d, 0x94, 0x17, 0x80, 0x00, /* lea rdx, [rdi + rdx + 0x80]      */
    0x00, 0x00,
    0x48, 0x29, 0xc1,                   /* sub rcx, rax                     */
    /* copy_first: */
    0x48, 0x85, 0xc0,                   /* test rax, rax                    */
    0x0f, 0x84, 0x14, 0x00, 0x00, 0x00, /* je copy_second                   */
    0x4d, 0x8b, 0x19,                   /* mov r11, [r9]                    */
    0x4c, 0x89, 0x1a,                   /* mov [rdx], r11                   */
    0x49, 0x83, 0xc1, 0x08,             /* add r9, 0x8                      */
    0x48, 0x83, 0xc2, 0x08,             /* add rdx, 0x8                     */
    0x48, 0x83, 0xe8, 0x08,             /* sub rax, 0x8                     */
    0xeb, 0xe3,                         /* jmp copy_first                   */
    /* copy_second: */
    0x48, 0x8d, 0x97, 0x80, 0x00, 0x00, /* lea rdx, [rdi + 0x80]            */
    0x00,
    /* copy_second_loop: */
    0x48, 0x85, 0xc9,                   /* test rcx, rcx                    */
    0x0f, 0x84, 0x14, 0x00, 0x00, 0x00, /* je publish                       */
    0x4d, 0x8b, 0x19,                   /* mov r11, [r9]                    */
    0x4c, 0x89, 0x1a,                   /* mov [rdx], r11                   */
    0x49, 0x83, 0xc1, 0x08,             /* add r9, 0x8                      */
    0x48, 0x83, 0xc2, 0x08,             /* add rdx, 0x8                     */
    0x48, 0x83, 0xe9, 0x08,             /* sub rcx, 0x8                     */
    0xeb, 0xe3,                         /* jmp copy_second_loop             */
    /* publish: */
    0x4c, 0x89, 0x17,                   /* mov [rdi], r10                   */
    /* beach: */
    0x49, 0x8b, 0x47, 0x68,             /* mov rax, [r15 + 0x68]            */
    0x04, 0x7f,                         /* add al, 0x7f                     */
    0x9e,                               /* sahf                             */
    0x4d, 0x8b, 0x5f, 0x60,             /* mov r11, [r15 + 0x60]            */
    0x4d, 0x8b, 0x57, 0x58,             /* mov r10, [r15 + 0x58]            */
    0x4d, 0x8b, 0x4f, 0x50,             /* mov r9, [r15 + 0x50]             */
    0x4d, 0x8b, 0x47, 0x48,             /* mov r8, [r15 + 0x48]             */
    0x49, 0x8b, 0x7f, 0x40,             /* mov rdi, [r15 + 0x40]            */
    0x49, 0x8b, 0x77, 0x38,             /* mov rsi, [r15 + 0x38]            */
    0x49, 0x8b, 0x57, 0x30,             /* mov rdx, [r15 + 0x30]            */
    0x49, 0x8b, 0x4f, 0x28,             /* mov rcx, [r15 + 0x28]            */
    0xc3,                               /* ret                              */
  };

  gum_x86_writer_put_bytes (cw, write_impl, sizeof (write_impl));
}

#elif defined (HAVE_ARM64)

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
emit_buffer_write_impl (GumArm64Writer * cw)
{
  static const guint32 write_impl[] = {
    0xa9028780U, /* stp x0, x1, [x28, 0x28]     */
    0xa9038f82U, /* stp x2, x3, [x28, 0x38]     */
    0xa9049784U, /* stp x4, x5, [x28, 0x48]     */
    0xa9059f86U, /* stp x6, x7, [x28, 0x58]     */
    0xd53b4207U, /* mrs x7, nzcv                */
    0xf9003787U, /* str x7, [x28, 0x68]         */
    0xf9400380U, /* ldr x0, [x28]               */
    0xf9400781U, /* ldr x1, [x28, 0x8]          */
    0xf9400002U, /* ldr x2, [x0]                */
    0xf9401403U, /* ldr x3, [x0, 0x28]          */
    0x91010004U, /* add x4, x0, 0x40            */
    0xc8dffc84U, /* ldar x4, [x4]               */
    0xb9403805U, /* ldr w5, [x0, 0x38]          */
    0x8b010047U, /* add x7, x2, x1              */
    0x35000105U, /* cbnz w5, drop_oldest        */
    0xcb0400e5U, /* sub x5, x7, x4              */
    0xeb0300bfU, /* cmp x5, x3                  */
    0x54000369U, /* b.ls copy                   */
    0xf9400805U, /* ldr x5, [x0, 0x10]          */
    0x910004a5U, /* add x5, x5, 0x1             */
    0xf9000805U, /* str x5, [x0, 0x10]          */
    0x1400002cU, /* b beach                     */
    /* drop_oldest: */
    0xf9400405U, /* ldr x5, [x0, 0x8]           */
    0xeb0400bfU, /* cmp x5, x4                  */
    0x9a8480a4U, /* csel x4, x5, x4, hi         */
    0xd280001bU, /* mov x27, 0x0                */
    /* make_room: */
    0xcb0400e5U, /* sub x5, x7, x4              */
    0xeb0300bfU, /* cmp x5, x3                  */
    0x54000149U, /* b.ls room_made              */
    0x9ac30885U, /* udiv x5, x4, x3             */
    0x9b0390a5U, /* msub x5, x5, x3, x4         */
    0x8b050005U, /* add x5, x0, x5              */
    0xf94040a5U, /* ldr x5, [x5, 0x80]          */
    0xd370fca5U, /* lsr x5, x5, 48              */
    0x927d30a5U, /* and x5, x5, 0xfff8          */
    0x8b050084U, /* add x4, x4, x5              */
    0x9100077bU, /* add x27, x27, 0x1           */
    0x17fffff5U, /* b make_room                 */
    /* room_made: */
    0xb40000dbU, /* cbz x27, copy               */
    0xf9400805U, /* ldr x5, [x0, 0x10]          */
    0x8b1b00a5U, /* add x5, x5, x27             */
    0xf9000805U, /* str x5, [x0, 0x10]          */
    0xf9000404U, /* str x4, [x0, 0x8]           */
    0xd5033bbfU, /* dmb ish                     */
    /* copy: */
    0x9ac30845U, /* udiv x5, x2, x3             */
    0x9b0388a5U, /* msub x5, x5, x3, x2         */
    0x9101c384U, /* add x4, x28, 0x70           */
    0xcb050066U, /* sub x6, x3, x5              */
    0xeb06003fU, /* cmp x1, x6                  */
    0x9a869026U, /* csel x6, x1, x6, ls         */
    0x8b050005U, /* add x5, x0, x5              */
    0x910200a5U, /* add x5, x5, 0x80            */
    /* copy_first: */
    0xb40000c6U, /* cbz x6, copy_second         */
    0xf840849bU, /* ldr x27, [x4], 0x8          */
    0xf80084bbU, /* str x27, [x5], 0x8          */
    0xd10020c6U, /* sub x6, x6, 0x8             */
    0xd1002021U, /* sub x1, x1, 0x8             */
    0x17fffffbU, /* b copy_first                */
    /* copy_second: */
    0x91020005U, /* add x5, x0, 0x80            */
    /* copy_second_loop: */
    0xb40000a1U, /* cbz x1, publish             */
    0xf840849bU, /* ldr x27, [x4], 0x8          */
    0xf80084bbU, /* str x27, [x5], 0x8          */
    0xd1002021U, /* sub x1, x1, 0x8             */
    0x17fffffcU, /* b copy_second_loop          */
    /* publish: */
    0xc89ffc07U, /* stlr x7, [x0]               */
    /* beach: */
    0xf9403787U, /* ldr x7, [x28, 0x68]         */
    0xd51b4207U, /* msr nzcv, x7                */
    0xa9459f86U, /* ldp x6, x7, [x28, 0x58]     */
    0xa9449784U, /* ldp x4, x5, [x28, 0x48]     */
    0xa9438f82U, /* ldp x2, x3, [x28, 0x38]     */
    0xa9428780U, /* ldp x0, x1, [x28, 0x28]     */
    0xd65f03c0U, /* ret                         */
  };

  gum_arm64_writer_put_bytes (cw, (const guint8 *) write_impl, sizeof (write_impl));
}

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
