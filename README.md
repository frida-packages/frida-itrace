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

## Compatibility

Version 8 needs Frida 17.31.0 or later, whose `Stalker.follow()` holds its
`data` until the followed thread has left the code compiled for it.

Version 7 and later use Stalker's user data register, so they require a Frida
build that provides `getUserDataReg()` on Stalker iterators. Tracers built
against older versions crash on arm64 with such builds, so upgrade frida-itrace
together with Frida.

## Buffer format

All data — both trace records and metadata events — is delivered
through the ringbuffer. This means the buffer can be drained
out-of-process (e.g. via shared memory on Darwin), and no data is
lost if the target crashes.

### Ringbuffer layout

```
offset 0:   uint64  head        (read cursor, owned by consumer)
offset 8:   uint64  tail        (write cursor, owned by producer)
offset 16:  uint64  lost        (records dropped due to full buffer)
offset 24:  uint64  capacity    (a multiple of 8)
offset 32:  uint8[] data
```

Every record and event occupies a multiple of 8 bytes, so positions in
the ring are always 8-aligned.

### Trace records

Written at the end of each executed basic block. The first 8 bytes
are a header word holding the record's total size in the top 16 bits
and the low 48 bits of the block's virtual address:

```
uint64_t header                 (record_size << 48 | (block_address & 0xffffffffffff))
<register writes>               (layout defined by the compile event)
```

The address is recovered by sign-extending bit 47, which restores the
top bits of kernel addresses too: `(int64_t) (header << 16) >> 16`.

The size equals the `record_size` field of the block's compile event
and is never zero, so the header is never zero either. A reader can use
it to step over a record of a block it has not been told about yet.

A record is only written while that leaves 64 KiB free, which is kept
for events. When there is not enough room, the record is dropped and
counted in `lost`. Compile events are not dropped: one that does not
fit even so is held back and written before the next event, once there
is room. Records of its block can be decoded from then on.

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

#### compile (type=1)

Emitted each time Stalker compiles a new basic block. Provides the
metadata needed to decode trace records for that block. Its
`block_address` is the plain address, without the size in the top
bits.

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

## Out-of-process reading

The ringbuffer can be read from another process using
`TraceBuffer.open()`, which remaps the buffer's memory via Mach VM
APIs (Darwin only for now):

```js
const buffer = TraceBuffer.open(location);
const reader = new TraceBufferReader(buffer);
```

Where `location` is the string returned by `buffer.location` in the
target process.
