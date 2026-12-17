# frida-itrace

Instruction tracer powered by Frida.

## Example

```js
import {
    TraceBuffer,
    TraceBufferReader,
    TraceSession,
} from "frida-itrace";

const strategy = {
    type: "thread",
    threadId: Process.enumerateThreads()[0].id,
};

const buffer = TraceBuffer.create();

const session = new TraceSession(strategy, buffer);
session.events.on("end", () => {
    send({ type: "itrace:end" });
});
session.open();

const reader = new TraceBufferReader(buffer);
setInterval(() => {
    const chunk = reader.read();
    if (chunk.byteLength === 0) return;
    send({ type: "itrace:chunk" }, chunk);
}, 10);
```

## Lifetime

A session lives until it has been garbage-collected and the thread it followed
has left the code Stalker compiled for it, which happens some time after
`close()` when following another thread. Until then `Stalker.follow()` holds
the session's native state, so a thread still running instrumented code never
sees it freed.

A buffer created with `TraceBuffer.create()` likewise lives until its
`TraceBuffer` and every session writing to it are gone.

## Scope

A session can be told what code to trace, or what to leave out:

```js
const session = new TraceSession(strategy, buffer, {
    scope: { include: [Process.mainModule, "libfoo.dylib"] },
});
```

`include` and `exclude` take modules, module names, and ranges of memory
(`{ base, size }`). Modules loaded later are out of scope when the scope is
`include`. The scope is fixed for the life of the session, and the trace
starts with an event describing it. Samples and patches go in code in scope.

Code out of scope writes no records, and its blocks get no compile events.
How it runs is up to `execution`:

- `followed` (the default): Stalker still follows it, so callbacks it makes
  into code in scope are traced.
- `native`: it runs at full speed, without Stalker. Callbacks it makes into
  code in scope then run natively too, and code out of scope that the thread
  is already running when tracing starts is followed, unrecorded, until it
  returns into scope. Calls through stubs, such as PLT entries and Mach-O
  `__stubs`, run natively too, but other jumps and tail calls out of scope are
  followed as with `followed`, and so are calls through 32-bit Arm stubs.

```js
scope: { include: [Process.mainModule], execution: "native" }
```

A call into code out of scope shows up as a call whose callee was not
followed: the next record is from where it returned to. With `followed`, a
callback in between shows up as code in scope reached from that call, at a
deeper stack pointer, and when the callback returns, the next record is
either another callback or where the call returned to. Registers that code
out of scope changes are not recorded, so the values a reader has for them
are stale until code in scope writes them again. Gaps from the scope never
count as `lost`.

## Registers

A session records every register value that traced code writes, unless told to
record only what syscalls are made with and return:

```js
const session = new TraceSession(strategy, buffer, { registers: "syscalls" });
```

A block's record is then its header alone, except in a block holding a syscall,
where the registers a syscall takes are written as it is about to execute: x0
to x8 and x16 on arm64, and rax, rdi, rsi, rdx, r10, r8 and r9 on x86_64. What
it returns is written right after it, as with `all`. A block that ends in a call
or a return also writes the stack pointer as that instruction is about to
execute, which is what telling frames apart needs. Samples and patch records are
written either way, but not the registers patches change.

## Samples

A sample records registers' values or reads memory each time an instruction is
about to execute. Both kinds are added with `addSample()`, or through the
session option `samples`, and removed with `removeSample()`, also while the
session is open: Stalker then compiles the blocks holding their addresses
again.

### Registers

A register sample records registers' values as writes at the instruction in
the block's record, which takes no callout:

```js
const id = session.addSample({ address, registers: ["x0", "x1", "sp"] });
session.removeSample(id);
```

It is how a session recording only syscalls' registers still shows chosen
values. Any register but the program counter.

### Memory

A memory sample writes what it read to the trace, in order with the block
records:

```js
const session = new TraceSession(strategy, buffer, {
    samples: [
        { address: open, source: "x0", read: { type: "cstring", maxSize: 256 } },
    ],
});
const id = session.addSample({
    address: handler,
    source: "[x1+8]",
    read: { type: "bytes", size: 64 },
});
session.removeSample(id);
```

`source` names a register, optionally with an offset, and in brackets it reads
a pointer from there first: `"x1"`, `"x1+8"`, `"[x1]"` and `"[x1+8]"` (or
`{ register, offset, indirect }`). A read takes `size` bytes, or a C string of
at most `maxSize` bytes, without its terminator; either at most 4096. A read
from memory that is not there never crashes the target: the record says how
far it got.

A read from the live part of the followed thread's stack, between its stack
pointer and the top, is a plain copy. Any other read asks the kernel, which
takes a syscall each time: some 400 ns on macOS arm64, against 30 ns.

The length can come from a register as the instruction is about to execute,
counting units of `scale` bytes (1 by default), of which at most `max` bytes
are read: `size: { register: "x2", scale: 4, max: 256 }`.

A memory sample can be made conditional on registers' values, which are checked
inline, before the instruction, so a sample that does not apply costs about as
much as nothing at all. With several conditions, all of them must hold; a
sample takes up to four:

```js
session.addSample({
    address: handler,
    source: "x1",
    read: { type: "cstring", maxSize: 256 },
    when: [{ register: "x0", equals: 3 }, { register: "x2", equals: 0 }],
});
```

#### Syscalls

A memory sample can go before every syscall instruction in scope (SVC on arm64,
SYSCALL on x86_64) in place of one address, which shows what syscalls made
inline, without libc, were given. With conditions on the register holding the
syscall's number, a list of such samples describes a table of syscalls and the
arguments worth reading:

```js
const path = { type: "cstring", maxSize: 1024 };
const syscalls = [
    { when: { register: "x16", equals: 338 }, source: "x0", read: path },
    { when: { register: "x16", equals: 466 }, source: "x1", read: path },
    {
        when: [{ register: "x16", equals: 0 }, { register: "x0", equals: 338 }],
        source: "x1",
        read: path,
    },
    {
        when: { register: "x16", equals: 202 },
        source: "x0",
        read: { type: "bytes", size: { register: "x1", scale: 4, max: 48 } },
    },
    {
        when: { register: "x16", equals: 274 },
        source: "x0",
        read: { type: "bytes", size: { register: "x1", max: 4096 } },
    },
];
const session = new TraceSession(strategy, buffer, {
    samples: syscalls.map(sample => ({ site: "syscalls", ...sample })),
});
```

These are `stat64()`'s path, `faccessat()`'s, `stat64()`'s again when made
through `syscall(2)`, which passes 0 in x16 and the number in x0, moving the
arguments up a register, then `sysctl()`'s MIB, whose length is x1 integers,
and `sysctlbyname()`'s name, whose length is in x1.

The number is in x16 on Apple OSes (negative for Mach traps), x8 on GNU/Linux
arm64, and rax on x86_64, where Apple OSes add a class in bits 24 and up
(`0x2000000` for BSD syscalls). Each condition is checked inline, one after
another, so a syscall that no sample applies to costs a few instructions per
sample and never a callout. Integer arguments need no sample, as they are in
the block records already, and so is what a syscall returns. Stalker compiles
every block with a syscall instruction again when a sample like this is added
or removed.

## Patches

A patch changes what an instruction does each time it is about to execute,
without touching the code:

```js
session.addPatch({ type: "set-register", address, register: "x0", value: 0 });
session.addPatch({ type: "skip", address });
session.addPatch({ type: "branch", address, outcome: "taken" });
session.addPatch({ type: "callout", address, callout, data });
```

- `set-register` sets a register first; not PC or SP.
- `skip` leaves the instruction out; not an unconditional branch or a return,
  which have nowhere to go on to.
- `branch` forces a conditional branch's outcome: the branch itself does not
  execute, and Stalker goes on following wherever it was sent.
- `callout` calls a `NativeCallback`, or a function in a `CModule`, of type
  `void (GumCpuContext * cpu_context, gpointer data)`, which may change the
  CPU context. The session keeps the callout and its `data` alive for as long
  as it lives, even after the patch is removed.

The trace shows what the patch did: the registers it may have changed are
recorded as written before the instruction, unless the session records only
syscalls' registers, and every time a patch applies, a patch record says so. Patches apply before samples at the same address, in the
order they were added, and like samples they can be added and removed while
the session is open.

## Code cache

Whether Stalker keeps the code it generates on disk is up to the application,
which opts in by setting `Stalker.cacheDir`:

```js
Stalker.cacheDir = "/path/to/cache";
```

A session that starts tracing while it is set caches its instrumented code
there, and later sessions, in this process or another, start from that code
rather than generating it again. The trace is the same either way; blocks with
samples or patches, and those where a range strategy ends, are always
generated afresh. A session that starts tracing while `Stalker.cacheDir` is
`null` generates all of its code.

## Compatibility

This version needs a Frida with Stalker's code cache, whose Gum provides
`gum_stalker_iterator_set_cache_data()` and
`gum_stalker_iterator_mark_uncacheable()`, has `Stalker.cacheDir`, and takes
`cache` in `Stalker.follow()`'s options.

Version 10 needs Frida 17.32.0 or later, whose CModule compiles `__atomic`
builtins on arm64 and x86_64. Its buffers cannot be shared with an earlier
version's reader or writer.

Version 8 needs Frida 17.31.0 or later, whose Gum provides
`gum_memory_read_into()`, `gum_stalker_iterator_put_chaining_jump()` and
`gum_stalker_iterator_release_user_data_reg()`, takes `exclude` in
`Stalker.follow()`'s options, holds the `data` given to it until the followed
thread has left the code compiled for it, and releases the callouts of a block
that outgrew itself when it is compiled again.

Version 7 and later use Stalker's user data register, so they require a Frida
build that provides `getUserDataReg()` on Stalker iterators. Tracers built
against older versions crash on arm64 with such builds, so upgrade frida-itrace
together with Frida.

## Buffer format

All data — both trace records and metadata events — is delivered
through the buffer. This means the buffer can be drained
out-of-process (e.g. via shared memory on Darwin), and no data is
lost if the target crashes.

The buffer holds two rings: one for trace records, and one for events.
`TraceBufferReader.read()` merges them back into a single stream, in the
order they were written, so a compile event always comes before the
records it describes. The stream is a sequence of whole items, trace
records and events, each a multiple of 8 bytes, and every chunk returned
starts and ends on an item boundary.

### Overrun

What happens when a record does not fit is chosen when the buffer is
created:

```js
const buffer = TraceBuffer.create({
    capacity: 32 * 1024 * 1024,
    eventCapacity: 32 * 1024 * 1024,
    overrun: "drop-oldest",
});
```

- `drop-newest` (the default) drops the record being written.
- `drop-oldest` discards as many of the oldest unread records as it takes,
  so the ring always holds the newest ones. That is what to read after the
  target has crashed, and it allows a flight recorder with no reader at
  all: read the buffer once, after the fact.
- `wait` drops nothing: the traced thread spins until the reader has made
  room, so the trace is complete and the thread runs no faster than it is
  read. It takes a reader outside the traced thread's reach, in another
  process or at least on a thread that needs no lock the traced one may
  hold. A writer that has spun some seconds over one record gives up for
  good: the buffer turns `drop-newest`, which `overrun` then says, and
  `lost` counts what follows.

`lost` counts the records that the writer dropped or discarded.
A reader that copies records the writer is discarding at the same time
notices, and leaves them out; with `drop-oldest`, a reader that cannot keep
up with the writer gets fewer records, never damaged ones, and each record
is either delivered or counted, never both.

A reader that loses that race once has nothing to gain from the oldest
records, since the writer is overwriting them as fast as it can copy. It
therefore skips ahead, to where the ring's tail was when it last read, which
the writer will not reach for as long as it takes to fill the ring, and says
so with a gap event in the stream. The records it skips never reach a reader
and are not in `lost`: the gap event says how many bytes they took. A reader
that reads only after the writer has stopped, as a flight recorder does,
never races and never skips.

Events are never discarded, since a lost compile event would leave every
later record of its block undecodable. They have a ring of their own, which
nothing but a reader frees. When an event does not fit, it waits in the
writer's memory, with those that follow it, until a later event finds room;
`eventsWaiting` counts them. A flight recorder must therefore have room for
every event of the run: compile events take some 200 bytes per block, and
starting an app compiles some hundred thousand blocks.

`bytesWritten` is how many bytes of records the writer has put in the ring
since the buffer was created, whether they were kept or not, so a buffer
whose session has yet to see its thread run reads 0.

### Region layout

```
offset 0:    uint64  tail            (record write position, owned by the writer)
offset 8:    uint64  reserved
offset 16:   uint64  lost            (records dropped or discarded)
offset 24:   uint64  event_tail      (event write position, owned by the writer)
offset 32:   uint64  events_waiting  (events waiting for room)
offset 40:   uint64  capacity        (of the record ring, a multiple of 8)
offset 48:   uint64  event_capacity  (of the event ring, a multiple of 8)
offset 56:   uint32  overrun         (0 = drop-newest, 1 = drop-oldest, 2 = wait)
offset 60:   uint32  reserved
offset 64:   uint64  head            (oldest record kept, claimed by either side)
offset 72:   uint64  event_head      (event read position, owned by the reader)
offset 80:   uint64  reserved[6]
offset 128:  uint8   records[capacity]
             uint8   events[event_capacity]
```

Positions count bytes from the start and never wrap; an item at position
`p` is found at offset `p % capacity` of its ring, and may continue at the
start of the ring. Every field but `head` has a single owner, which needs
no more than loads and stores.

Unread records lie between `head` and `tail`. Both sides move `head` past
whole records with a compare-and-swap, which is how each record is claimed
once: by the reader, which delivers it, or by the writer, which discards it
under `drop-oldest` and counts it in `lost`. The writer claims records before
it overwrites them, and a reader copies records, then reads `head` again and
drops those the writer has claimed meanwhile; if its claim fails, the writer
claimed more, and it drops those too. A reader that skips ahead claims the
records up to the position it skips to, which is a record boundary since the
ring's tail always is one.

Each item in the event ring is the event preceded by a `uint64` holding
the record ring's `tail` when it was written. The event belongs before the
first record at or after that position, which is how the reader merges
the two.

### Trace records

The first 8 bytes of every record are a header word holding the record's
total size in the top 16 bits and a 48-bit value in the rest. The size is a
multiple of 8, so its low 3 bits are free: they hold the record's kind.

```
size = (header >> 48) & 0xfff8
kind = (header >> 48) & 7
```

A reader steps over a record of a kind it does not know by its size.

#### block (kind=0)

Written at the end of each executed basic block. A syscall instruction ends
its block, whose record is written as the syscall is about to execute, so a
syscall that never returns, such as one ending the process, is still traced.
The 48-bit value is the low 48 bits of the block's virtual address:

```
uint64_t header                 (record_size << 48 | (block_address & 0xffffffffffff))
<register writes>               (layout defined by the compile event)
```

The address is recovered by sign-extending bit 47, which restores the
top bits of kernel addresses too: `(int64_t) (header << 16) >> 16`.

The size equals the `record_size` field of the block's compile event
and is never zero, so the header is never zero either. A reader can use
it to step over a record of a block it has not been told about yet, which
happens to the records written while the block's compile event waits for
room.

What a syscall returns is written at the start of the block after it, at offset
0: x0, x1 and NZCV on arm64, and rax and rdx on x86_64, whose flags are never
written, since the CPU context has no slot for them. A session recording only
syscalls' registers also writes what a syscall takes, at the syscall's own
offset, and nothing else.

Sample and patch records are written as the instruction is about to
execute, so they come before the record of the block it belongs to.

#### sample (kind=1)

```
uint64_t header                 (record_size << 48 | 1 << 48 | sample_id)
uint64_t address                (what was read from, or the pointer that could not be)
uint32_t status                 (0 = complete, 1 = truncated, 2 = fault, 3 = pointer fault)
uint32_t length                 (bytes read)
uint8_t  data[length]           (zero-padded up to a multiple of 8)
```

A read is truncated when it ran into memory that is not there, or when a C
string did not end within `maxSize` bytes. A fault means nothing could be read
at `address`, and a pointer fault that the pointer to read from could not be.

#### patch (kind=2)

```
uint64_t header                 (8 << 48 | 2 << 48 | patch_id)
```

### Events

Events are distinguished from trace records by a zero sentinel in the
first 8 bytes. All events share a common 16-byte header:

```
uint64_t sentinel = 0
uint32_t type
uint32_t payload_size           (bytes after header, excluding padding)
```

The payload is followed by zero padding up to a multiple of 8, so the
next item starts `16 + align8(payload_size)` bytes after the event.

Event types:

| Type | Value | Description             |
|------|-------|-------------------------|
| compile | 1 | Basic block compiled    |
| start   | 2 | Tracing started         |
| end     | 3 | Tracing ended           |
| panic   | 4 | Fatal instrumentation error |
| sample  | 5 | Sample described        |
| patch   | 6 | Patch described         |
| scope   | 7 | Scope of the trace      |
| gap     | 8 | Records skipped by the reader |

#### compile (type=1)

Emitted each time Stalker compiles a basic block, which it does again when a
sample or patch in it is added or removed. Provides the metadata needed to
decode trace records for that block, and the latest one for a block describes
the records that follow it. A block that outgrew its space is described twice in
a row: first as compiled to measure it, then as it runs. Its `block_address` is
the plain address, without the size in the top bits.

```
uint64_t block_address
uint32_t block_size
uint32_t record_size            (trace record size for this block)
uint16_t num_writes
uint16_t name_size
uint64_t compiled_address
uint32_t compiled_size
uint64_t module_base            (0 if no module)
uint16_t module_path_size       (0 if no module)
uint16_t terminator             (how the block's last instruction leaves it)
write[num_writes]:
    uint32_t block_offset
    uint32_t reg_index
char     name[name_size]
char     module_path[module_path_size]
uint8_t  code[block_size]
```

The `terminator` tells a reader how control leaves the block, which is
what it needs to follow calls and returns:

| Terminator | Value | Last instruction                                    |
|------------|-------|-----------------------------------------------------|
| other      | 0     | None that branches; execution falls through         |
| call       | 1     | A call, e.g. BL, BLR, BLRAA, CALL                   |
| return     | 2     | A return, e.g. RET, RETAA, RETAB, RET imm           |
| jump       | 3     | Any other branch, e.g. B, B.cond, CBZ, BR, JMP, Jcc |

A call always ends its block, so the next record is either the callee's
first block or, when the callee was not followed, the block at the
return address: `block_address + block_size`. The one exception is an
x86 call to the next instruction, which only reads the program counter
and stays inside its block.

#### start (type=2)

Emitted once when the first block executes. Contains the register
schema and initial CPU context.

```
uint32_t num_regs
uint32_t context_size
reg_spec[num_regs]:             (8 bytes each)
    uint8_t  name_size
    char     name[6]            (zero-padded)
    uint8_t  reg_size
uint8_t  context[context_size]  (raw GumCpuContext)
```

#### end (type=3)

Emitted when the end address is reached (range-based tracing). Empty
payload.

#### panic (type=4)

Emitted on fatal instrumentation errors (e.g. unhandled register).
Payload is the raw message bytes; length equals `payload_size`.

#### sample (type=5)

Emitted when a sample is added, before any of its records.

```
uint64_t address                (of the instruction, or 0)
uint32_t sample_id
uint32_t reg_index              (in the start event's register list)
int64_t  offset
uint32_t size                   (bytes, or the most read with a length from a register)
uint8_t  source                 (0 = register + offset, 1 = pointer read from there)
uint8_t  read                   (0 = bytes, 1 = C string)
uint8_t  site                   (0 = the instruction at address, 1 = every syscall instruction)
uint8_t  length                 (0 = size, 1 = register × scale)
uint32_t length_reg_index       (in the start event's register list)
uint32_t length_scale
uint32_t num_conditions         (all must hold)
uint32_t reserved
condition[num_conditions]:
    uint32_t reg_index          (in the start event's register list)
    uint32_t reserved
    uint64_t value
```

#### patch (type=6)

Emitted when a patch is added, before any of its records.

```
uint64_t address                (of the instruction)
uint32_t patch_id
uint32_t kind                   (1 = set-register, 2 = skip, 3 = branch, 4 = callout)
uint64_t value                  (set-register)
uint32_t reg_index              (set-register)
uint32_t outcome                (branch: 0 = not taken, 1 = taken)
```

Ids are unique within a session, across samples and patches.

#### scope (type=7)

Emitted when the session is created with a scope. Code out of scope writes
no records, so gaps there are by design.

```
uint32_t selection              (0 = include, 1 = exclude)
uint32_t execution              (0 = followed, 1 = native)
uint32_t num_ranges
range[num_ranges]:              (sorted by base, disjoint)
    uint64_t base
    uint64_t size
```

#### gap (type=8)

Never in the event ring: the reader puts it in the stream where it skipped
ahead, so the records before it and those after it are not consecutive.

```
uint64_t skipped                (bytes of records skipped)
```

## Out-of-process reading

The buffer can be read from another process using
`TraceBuffer.open()`, on Darwin and Linux:

```js
const buffer = TraceBuffer.open(location);
const reader = new TraceBufferReader(buffer);
```

Where `location` is the string returned by `buffer.location` in the
target process.

On Darwin the reader remaps the buffer's memory via Mach VM APIs, which
takes `task_for_pid()` on the target. On Linux, Android included, a buffer
lives in a memfd that the target keeps open, and the reader maps it through
`/proc/<pid>/fd/<fd>`, which takes the access to the target that
ptrace's read mode grants: the same user, or root.
