import * as backend from "./backend.js";
import * as reader from "./reader.js";

import EventEmitter from "events";
import type { TypedEmitter } from "tiny-typed-emitter";

const BUFFER_HEADER_SIZE = 128;
const BUFFER_OFFSET_TAIL = 0;
const BUFFER_OFFSET_LOST = 16;
const BUFFER_OFFSET_EVENTS_WAITING = 32;
const BUFFER_OFFSET_CAPACITY = 40;
const BUFFER_OFFSET_EVENT_CAPACITY = 48;
const BUFFER_OFFSET_OVERRUN = 56;

const MIN_CAPACITY = 64 * 1024;

const OVERRUN_POLICIES: OverrunPolicy[] = ["drop-newest", "drop-oldest", "wait"];

const PROT_READ = 1;
const PROT_WRITE = 2;
const MAP_SHARED = 1;
const MAP_PRIVATE = 2;
const MAP_FAILED = ptr("0xffffffffffffffff");
const O_RDWR = 2;
const O_CLOEXEC = 0x80000;
const MFD_CLOEXEC = 1;
const MEMFD_CREATE_SYSCALLS: Partial<Record<Architecture, number>> = { arm64: 279, x64: 319, arm: 385, ia32: 356 };

const KERN_SUCCESS = 0;
const VM_FLAGS_ANYWHERE = 1;
const VM_INHERIT_NONE = 2;

const MAX_SAMPLE_SIZE = 4096;
const MAX_BLOCKS_PER_ADDRESS = 64;

const SAMPLE_SOURCES = ["direct", "indirect"];
const SAMPLE_READS: SampleRead["type"][] = ["bytes", "cstring"];
const SAMPLE_LENGTHS = ["fixed", "register"];
const MAX_SAMPLE_CONDITIONS = 4;
const SAMPLE_CONDITION_SIZE = 16;
const SAMPLE_SITES = ["address", "syscalls"];
const PATCH_KINDS: PatchSpec["type"][] = ["set-register", "skip", "branch", "callout"];
const BRANCH_OUTCOMES: BranchOutcome[] = ["not-taken", "taken"];
const SCOPE_SELECTIONS: ScopeSelection[] = ["include", "exclude"];
const SCOPE_EXECUTIONS: ScopeExecution[] = ["followed", "native"];
const REGISTER_RECORDINGS: RegisterRecording[] = ["all", "syscalls"];
const ADDRESS_SPACE_END = 2 ** 48;

const getBackend = memoize(_getBackend);
const getBackendDigest = memoize(_getBackendDigest);
const getBackendApi = memoize(_getBackendApi);
const getReadImpl = memoize(_getReadImpl);
const getPosixApi = memoize(_getPosixApi);
const getDarwinApi = memoize(_getDarwinApi);

const regions = new WeakMap<TraceBuffer, NativePointer>();
const memoryFds = new WeakMap<TraceBuffer, number>();
const endHandlers = new Map<string, () => void>();

export type TraceStrategy = TraceThreadStrategy | TraceRangeStrategy;

export interface TraceThreadStrategy {
    type: "thread";
    threadId: number;
}

export interface TraceRangeStrategy {
    type: "range";
    start: NativePointer;
    end: NativePointer;
}

export class TraceSession {
    events = new EventEmitter() as TypedEmitter<TraceSessionEvents>;

    #handle: SessionHandle;
    #scope: ResolvedScope = { selection: "exclude", ranges: [] };
    #exclusions: MemoryRange[] = [];
    #syscallSamples = new Set<number>();
    #threadId: number | undefined;
    #listener: InvocationListener | undefined;
    #registers: RegisterRecording;

    constructor(
            public strategy: TraceStrategy,
            public buffer: TraceBuffer,
            options: TraceSessionOptions = {}) {
        const api = getBackendApi();

        const endAddress = (strategy.type === "range") ? strategy.end : NULL;
        this.#registers = options.registers ?? "all";
        const registers = REGISTER_RECORDINGS.indexOf(this.#registers);
        this.#handle = new SessionHandle(api.itrace_session_new(getRegion(buffer), endAddress, registers), buffer);

        if (options.scope !== undefined) {
            this.#applyScope(options.scope);
        }

        options.samples?.forEach(spec => this.addSample(spec));
        options.patches?.forEach(spec => this.addPatch(spec));
    }

    /**
     * Records registers' values, or reads memory, each time the instruction at
     * `spec.address` is about to execute, and returns the sample's id. Memory
     * can instead be read before every syscall instruction.
     */
    addSample(spec: SampleSpec): number {
        return ("registers" in spec) ? this.#addRegisterSample(spec) : this.#addMemorySample(spec);
    }

    #addRegisterSample(spec: RegisterSampleSpec): number {
        const address = spec.address.strip();
        this.#checkInScope(address);
        const sampled = spec.registers.reduce((mask, name) => {
            const index = registerIndex(name);
            if (index === 0) {
                throw new Error(`a register sample cannot be of ${name}`);
            }
            return mask.or(uint64(1).shl(index));
        }, uint64(0));
        const id = getBackendApi().itrace_session_add_register_sample(this.#handle, address, sampled);
        this.#invalidate(address);
        return id;
    }

    #addMemorySample(spec: MemorySampleSpec): number {
        const address = ("address" in spec) ? spec.address.strip() : NULL;
        if ("address" in spec) {
            this.#checkInScope(address);
        }
        const source = parseSampleSource(spec.source);
        const length = parseSampleLength((spec.read.type === "bytes") ? spec.read.size : spec.read.maxSize);
        const conditions = parseSampleConditions(spec.when);
        const site = ("address" in spec) ? "address" : spec.site;
        const id = getBackendApi().itrace_session_add_memory_sample(this.#handle, SAMPLE_SITES.indexOf(site), address,
            registerIndex(source.register), source.offset ?? 0, SAMPLE_SOURCES.indexOf(source.indirect ? "indirect" : "direct"),
            SAMPLE_READS.indexOf(spec.read.type), length.max, SAMPLE_LENGTHS.indexOf(length.kind), length.regIndex,
            length.scale, conditions.described, conditions.count);
        if (site === "syscalls") {
            this.#syscallSamples.add(id);
            this.#invalidateSyscalls();
        } else {
            this.#invalidate(address);
        }
        return id;
    }

    removeSample(id: number) {
        const address = this.#removeProbe(id);
        if (this.#syscallSamples.delete(id)) {
            this.#invalidateSyscalls();
        } else {
            this.#invalidate(address);
        }
    }

    /**
     * Changes what the instruction at `spec.address` does each time it is
     * about to execute, without touching the code, and returns the patch's
     * id.
     */
    addPatch(spec: PatchSpec): number {
        const address = spec.address.strip();
        this.#checkInScope(address);
        checkPatchable(spec);

        let regIndex = 0;
        let value: UInt64 = uint64(0);
        let outcome = 0;
        let callout = NULL;
        let calloutData = NULL;
        switch (spec.type) {
            case "set-register":
                regIndex = registerIndex(spec.register);
                value = uint64(spec.value.toString());
                break;
            case "branch":
                outcome = BRANCH_OUTCOMES.indexOf(spec.outcome);
                break;
            case "callout":
                callout = spec.callout;
                calloutData = spec.data ?? NULL;
                break;
        }

        const id = getBackendApi().itrace_session_add_patch(this.#handle, address, PATCH_KINDS.indexOf(spec.type) + 1,
            regIndex, value, outcome, callout, calloutData);
        if (spec.type === "callout") {
            this.#handle.callouts.push(spec);
        }
        this.#invalidate(address);
        return id;
    }

    removePatch(id: number) {
        this.#invalidate(this.#removeProbe(id));
    }

    open() {
        const { strategy } = this;
        if (strategy.type === "thread") {
            const { threadId } = strategy;
            const thread = Process.enumerateThreads().find(t => t.id === threadId)!;
            this.#followThread(threadId, thread.context.sp);
        } else {
            const session = this;
            this.#listener = Interceptor.attach(strategy.start, function () {
                if (session.#threadId === undefined) {
                    session.#followThread(this.threadId, this.context.sp);
                }
            });
        }
    }

    close() {
        if (this.#threadId !== undefined) {
            Stalker.unfollow(this.#threadId);
            this.#threadId = undefined;
            endHandlers.delete(this.#handle.toString());
        }
        if (this.#listener !== undefined) {
            this.#listener.detach();
            this.#listener = undefined;
        }
    }

    #applyScope(scope: TraceScope) {
        const selection: ScopeSelection = ("include" in scope) ? "include" : "exclude";
        const execution = scope.execution ?? "followed";
        const ranges = mergeRanges((("include" in scope) ? scope.include : scope.exclude).map(resolveScopeTarget));

        const described = Memory.alloc(Math.max(ranges.length, 1) * 16);
        ranges.forEach(({ base, size }, i) => {
            described.add(i * 16).writePointer(base);
            described.add(i * 16 + 8).writeU64(size);
        });
        getBackendApi().itrace_session_set_scope(this.#handle, SCOPE_SELECTIONS.indexOf(selection),
            SCOPE_EXECUTIONS.indexOf(execution), described, ranges.length);

        this.#scope = { selection, ranges };
        if (execution === "native") {
            this.#exclusions = (selection === "include") ? complementOf(ranges) : ranges;
        }
    }

    #checkInScope(address: NativePointer) {
        const { selection, ranges } = this.#scope;
        const inRanges = ranges.some(({ base, size }) => address.compare(base) >= 0 && address.compare(base.add(size)) < 0);
        if (inRanges !== (selection === "include")) {
            throw new Error(`${address} is out of the trace's scope`);
        }
    }

    #removeProbe(id: number): NativePointer {
        const address = Memory.alloc(Process.pointerSize);
        if (!getBackendApi().itrace_session_remove_probe(this.#handle, id, address)) {
            throw new Error(`no probe with id ${id}`);
        }
        return address.readPointer();
    }

    #invalidate(address: NativePointer) {
        const starts = Memory.alloc(MAX_BLOCKS_PER_ADDRESS * 8);
        const n = getBackendApi().itrace_session_find_blocks(this.#handle, address, starts, MAX_BLOCKS_PER_ADDRESS);
        this.#invalidateBlocks(starts, n);
    }

    #invalidateSyscalls() {
        const api = getBackendApi();
        let capacity = 0;
        let starts: NativePointer;
        let n: number;
        do {
            capacity = Math.max(capacity * 2, MAX_BLOCKS_PER_ADDRESS);
            starts = Memory.alloc(capacity * 8);
            n = api.itrace_session_find_syscall_blocks(this.#handle, starts, capacity);
        } while (n > capacity);
        this.#invalidateBlocks(starts, n);
    }

    #invalidateBlocks(starts: NativePointer, n: number) {
        const threadId = this.#threadId;
        if (threadId === undefined) {
            return;
        }

        for (let i = 0; i !== n; i++) {
            Stalker.invalidate(threadId, starts.add(i * 8).readPointer());
        }
    }

    #followThread(threadId: number, stackPointer: NativePointer) {
        const stack = Process.findRangeByAddress(stackPointer.strip())!;
        getBackendApi().itrace_session_set_stack(this.#handle, stack.base, stack.base.add(stack.size));

        this.#threadId = threadId;
        endHandlers.set(this.#handle.toString(), this.#onEnd);
        Stalker.follow(threadId, {
            transform: getBackend().transform,
            data: this.#handle,
            exclude: this.#exclusions,
            cache: this.#prepareCache(),
        });
    }

    #prepareCache(): StalkerCacheOptions | undefined {
        if (Stalker.cacheDir === null) {
            return undefined;
        }

        const backend = getBackend();
        return {
            key: `frida-itrace:${getBackendDigest()}:registers=${this.#registers}`,
            regions: [{
                name: "itrace-write-impl",
                base: backend.itrace_write_impl.readPointer().strip(),
                size: backend.itrace_write_impl_size.readU32(),
            }],
            userData: "embedded",
            restore: backend.restore,
        };
    }

    #onEnd = () => {
        setImmediate(() => {
            this.close();
            this.events.emit("end");
        });
    };
}

export interface TraceSessionEvents {
    end: () => void,
}

export interface TraceSessionOptions {
    /**
     * Code to trace, or to leave out. Code out of scope runs unrecorded.
     */
    scope?: TraceScope;

    /**
     * Which register values the trace records: every one that traced code
     * writes (`all`, the default), or only those a syscall is made with and
     * returns, plus the stack pointer at calls and returns (`syscalls`), which
     * leaves most blocks' records their address alone.
     */
    registers?: RegisterRecording;

    samples?: SampleSpec[];
    patches?: PatchSpec[];
}

export type TraceScope = (
    | { include: ScopeTarget[] }
    | { exclude: ScopeTarget[] }
) & {
    /**
     * How code out of scope runs: `followed` by Stalker, which then sees
     * callbacks it makes into code in scope, or `native`, at full speed but
     * with those callbacks running natively too. Defaults to `followed`.
     */
    execution?: ScopeExecution;
};

export type RegisterRecording = "all" | "syscalls";

export type ScopeSelection = "include" | "exclude";

export type ScopeExecution = "followed" | "native";

/**
 * A module, a module's name, or a range of memory.
 */
export type ScopeTarget = Module | string | MemoryRange;

interface ResolvedScope {
    selection: ScopeSelection;
    ranges: MemoryRange[];
}

export type PatchSpec =
    | SetRegisterPatchSpec
    | SkipPatchSpec
    | BranchPatchSpec
    | PatchCalloutSpec
    ;

/**
 * Sets a register before the instruction executes. Not `pc` or `sp`.
 */
export interface SetRegisterPatchSpec {
    type: "set-register";
    address: NativePointer;
    register: string;
    value: number | Int64 | UInt64 | NativePointer;
}

/**
 * Leaves the instruction out, falling through to the next one. A call is
 * skippable, which is how a call is suppressed. Not an unconditional branch or
 * a return, which have nowhere to fall through to.
 */
export interface SkipPatchSpec {
    type: "skip";
    address: NativePointer;
}

/**
 * Forces a conditional branch's outcome. The branch itself does not execute.
 */
export interface BranchPatchSpec {
    type: "branch";
    address: NativePointer;
    outcome: BranchOutcome;
}

export type BranchOutcome = "taken" | "not-taken";

/**
 * Calls `callout` with the CPU context before the instruction executes,
 * which it may change. A NativeCallback, or a function in a CModule, of
 * type `void (GumCpuContext * cpu_context, gpointer data)`.
 */
export interface PatchCalloutSpec {
    type: "callout";
    address: NativePointer;
    callout: NativePointer;
    data?: NativePointer;
}

export type SampleSpec = RegisterSampleSpec | MemorySampleSpec;

/**
 * Registers to record before the instruction at `address` executes. Not `pc`.
 */
export interface RegisterSampleSpec {
    address: NativePointer;
    registers: string[];
}

export type MemorySampleSpec = SampleSite & SampleDetails;

export type SampleSite =
    /**
     * Address of the instruction to sample before.
     */
    | { address: NativePointer }
    /**
     * Every syscall instruction in scope.
     */
    | { site: "syscalls" }
    ;

export interface SampleDetails {
    /**
     * Where the memory is: a register, an offset from one, or a pointer read
     * from there. As a string: `"x1"`, `"x1+8"`, `"[x1]"` or `"[x1+8]"`.
     */
    source: string | SampleSource;

    read: SampleRead;

    /**
     * Samples only when registers hold values, all of them, which is checked
     * inline, without the cost of a sample when they do not.
     */
    when?: SampleCondition | SampleCondition[];
}

export interface SampleCondition {
    register: string;
    equals: number | Int64 | UInt64 | NativePointer;
}

export interface SampleSource {
    register: string;
    offset?: number;
    indirect?: boolean;
}

export type SampleRead =
    | { type: "bytes", size: SampleLength }
    | { type: "cstring", maxSize: SampleLength }
    ;

/**
 * A number of bytes, or a register holding a count of units of `scale` bytes
 * each, of which at most `max` bytes are read.
 */
export type SampleLength = number | RegisterSampleLength;

export interface RegisterSampleLength {
    register: string;
    scale?: number;
    max: number;
}

class SessionHandle extends NativePointer {
    callouts: PatchCalloutSpec[] = [];

    constructor(session: NativePointer, public buffer: TraceBuffer) {
        super(session);
        Script.bindWeak(this, freeSession.bind(null, session));
    }
}

function freeSession(session: NativePointer) {
    getBackendApi().itrace_session_free(session);
}

/**
 * Ringbuffer where trace data gets written.
 */
export class TraceBuffer {
    get location(): string {
        const pid = Process.id;
        const { regionBase, regionSize } = this;
        const fd = memoryFds.get(this);
        return JSON.stringify({ pid, regionBase, regionSize, fd });
    }

    get overrun(): OverrunPolicy {
        return OVERRUN_POLICIES[this.regionBase.add(BUFFER_OFFSET_OVERRUN).readU32()];
    }

    get bytesWritten(): number {
        return this.regionBase.add(BUFFER_OFFSET_TAIL).readU64().toNumber();
    }

    constructor(
        public regionBase: NativePointer,
        public regionSize: number,
        release: () => void) {
        Script.bindWeak(this, release);
    }

    static create(config: TraceBufferConfig = {}): TraceBuffer {
        const capacity = roundUpToWordSize(config.capacity ?? 32 * 1024 * 1024);
        const eventCapacity = roundUpToWordSize(config.eventCapacity ?? capacity);
        const overrun = config.overrun ?? "drop-newest";
        if (capacity < MIN_CAPACITY || eventCapacity < MIN_CAPACITY) {
            throw new Error(`capacity and eventCapacity must be at least ${MIN_CAPACITY} bytes`);
        }
        const regionSize = roundUpToPageSize(BUFFER_HEADER_SIZE + capacity + eventCapacity);

        const { base: nativeBuffer, fd } = allocateRegion(regionSize);
        nativeBuffer.add(BUFFER_OFFSET_CAPACITY).writeU64(capacity);
        nativeBuffer.add(BUFFER_OFFSET_EVENT_CAPACITY).writeU64(eventCapacity);
        nativeBuffer.add(BUFFER_OFFSET_OVERRUN).writeU32(OVERRUN_POLICIES.indexOf(overrun));

        const api = getBackendApi();
        const region = api.itrace_region_new(nativeBuffer, regionSize);
        const buffer = new TraceBuffer(nativeBuffer, regionSize, () => {
            api.itrace_region_free(region);
            if (fd !== null) {
                getPosixApi().close(fd);
            }
        });
        regions.set(buffer, region);
        if (fd !== null) {
            memoryFds.set(buffer, fd);
        }
        return buffer;
    }

    static open(location: string): TraceBuffer {
        const { pid, regionBase, regionSize, fd } = JSON.parse(location);
        switch (Process.platform) {
            case "darwin":
                return openDarwinRegion(pid, uint64(regionBase), regionSize);
            case "linux":
                return openLinuxRegion(pid, fd, regionSize);
            default:
                throw new Error("shared memory is only supported on Darwin and Linux");
        }
    }

    /**
     * Releases the target's control port cached by open(). Call it once the
     * target is gone, so the port is not held and its pid not taken for a later
     * process that reuses it.
     */
    static forgetTarget(pid: number): void {
        if (Process.platform !== "darwin") {
            return;
        }
        const task = darwinTargetPorts.get(pid);
        if (task === undefined) {
            return;
        }
        darwinTargetPorts.delete(pid);
        const api = getDarwinApi();
        api.mach_port_deallocate(api.mach_task_self(), task);
    }
}

function openDarwinRegion(pid: number, regionBase: UInt64, regionSize: number): TraceBuffer {
    const api = getDarwinApi();
    const self = api.mach_task_self();
    const task = taskForTarget(pid);

    const targetAddress = Memory.alloc(8 + 4 + 4);
    const curProtection = targetAddress.add(8);
    const maxProtection = curProtection.add(4);
    checkKernResult("mach_vm_remap",
        api.mach_vm_remap(
            self,
            targetAddress,
            regionSize,
            0,
            VM_FLAGS_ANYWHERE,
            task,
            regionBase,
            0,
            curProtection,
            maxProtection,
            VM_INHERIT_NONE));
    const localRegionBase = ptr(targetAddress.readU64().toString());

    return new TraceBuffer(localRegionBase, regionSize,
        deallocateDarwinRegion.bind(null, localRegionBase, regionSize));
}

function openLinuxRegion(pid: number, fd: number, regionSize: number): TraceBuffer {
    const api = getPosixApi();

    const path = `/proc/${pid}/fd/${fd}`;
    const opened = api.open(Memory.allocUtf8String(path), O_RDWR | O_CLOEXEC);
    if (opened.value === -1) {
        throw new Error(`unable to open ${path} (errno=${opened.errno})`);
    }

    const mapped = api.mmap(NULL, regionSize, PROT_READ | PROT_WRITE, MAP_SHARED, opened.value, 0);
    api.close(opened.value);
    if (mapped.value.equals(MAP_FAILED)) {
        throw new Error(`unable to map ${path} (errno=${mapped.errno})`);
    }
    const localRegionBase = mapped.value;

    return new TraceBuffer(localRegionBase, regionSize, () => api.munmap(localRegionBase, regionSize));
}

// task_for_pid is permitted only early in a target's life — while it is held at
// launch — and is refused once the target hardens or begins to exit. A buffer
// armed after that would be unmappable, so the control port taken for the first
// buffer is kept and reused for the rest, until forgetTarget() lets it go.
const darwinTargetPorts = new Map<number, number>();

function taskForTarget(pid: number): number {
    const cached = darwinTargetPorts.get(pid);
    if (cached !== undefined) {
        return cached;
    }
    const api = getDarwinApi();
    const taskBuf = Memory.alloc(4);
    checkKernResult("task_for_pid", api.task_for_pid(api.mach_task_self(), pid, taskBuf));
    const task = taskBuf.readU32();
    darwinTargetPorts.set(pid, task);
    return task;
}

export interface TraceBufferConfig {
    /**
     * Capacity of the record ring, in bytes. At least 64 KiB.
     */
    capacity?: number;

    /**
     * Capacity of the event ring, in bytes. At least 64 KiB. Defaults to the
     * capacity.
     */
    eventCapacity?: number;

    /**
     * What gives way when a record does not fit: the record being written
     * (`drop-newest`, the default), as many of the oldest unread records as it
     * takes (`drop-oldest`), or the traced thread, which waits for the reader
     * to make room (`wait`).
     */
    overrun?: OverrunPolicy;
}

export type OverrunPolicy = "drop-newest" | "drop-oldest" | "wait";

export class TraceBufferReader {
    #chunk: NativePointer;
    #records: NativePointer;
    #chunkSize: number;
    #state = Memory.alloc(8);

    #emptyBuffer = new ArrayBuffer(0);

    /**
     * Number of records dropped or discarded before they could be read.
     */
    get lost(): number {
        return this.buffer.regionBase.add(BUFFER_OFFSET_LOST).readU64().toNumber();
    }

    /**
     * Number of events waiting in the writer's memory for room in the event
     * ring.
     */
    get eventsWaiting(): number {
        return this.buffer.regionBase.add(BUFFER_OFFSET_EVENTS_WAITING).readU64().toNumber();
    }

    constructor(
            public buffer: TraceBuffer,
            config: TraceBufferReaderConfig = {}) {
        const chunkSize = config.chunkSize ?? 4 * 1024 * 1024;
        if (chunkSize < MIN_CAPACITY) {
            throw new Error(`chunkSize must be at least ${MIN_CAPACITY} bytes`);
        }
        this.#chunk = Memory.alloc(chunkSize);
        this.#records = Memory.alloc(chunkSize);
        this.#chunkSize = chunkSize;
    }

    read(): ArrayBuffer {
        const n = getReadImpl()(this.buffer.regionBase, this.#chunk, this.#chunkSize, this.#records, this.#state) as number;
        if (n === 0) {
            return this.#emptyBuffer;
        }
        return this.#chunk.readByteArray(n)!;
    }
}

export interface TraceBufferReaderConfig {
    /**
     * Maximum number of bytes per read. At least 64 KiB.
     */
    chunkSize?: number;
}

function resolveScopeTarget(target: ScopeTarget): MemoryRange {
    if (typeof target === "string") {
        target = Process.getModuleByName(target);
    }
    return { base: target.base.strip(), size: target.size };
}

function mergeRanges(ranges: MemoryRange[]): MemoryRange[] {
    const merged: MemoryRange[] = [];
    for (const range of ranges.sort((a, b) => a.base.compare(b.base))) {
        const last = merged[merged.length - 1];
        if (last !== undefined && range.base.compare(last.base.add(last.size)) <= 0) {
            const end = Math.max(endOf(last), endOf(range));
            merged[merged.length - 1] = { base: last.base, size: end - addressOf(last.base) };
        } else {
            merged.push(range);
        }
    }
    return merged;
}

function complementOf(ranges: MemoryRange[]): MemoryRange[] {
    const gaps: MemoryRange[] = [];
    let start = 0;
    for (const range of ranges) {
        const base = addressOf(range.base);
        if (base > start) {
            gaps.push({ base: ptr(start), size: base - start });
        }
        start = endOf(range);
    }
    gaps.push({ base: ptr(start), size: ADDRESS_SPACE_END - start });
    return gaps;
}

function endOf({ base, size }: MemoryRange): number {
    return addressOf(base) + size;
}

function addressOf(pointer: NativePointer): number {
    return uint64(pointer.toString()).toNumber();
}

function parseSampleSource(source: string | SampleSource): SampleSource {
    if (typeof source !== "string") {
        return source;
    }

    const match = /^\s*(\[)?\s*(\w+)\s*(?:([+-])\s*(0x[0-9a-f]+|\d+))?\s*(\])?\s*$/i.exec(source);
    if (match === null || (match[1] === undefined) !== (match[5] === undefined)) {
        throw new Error(`invalid sample source: ${source}`);
    }
    const [, open, register, sign, magnitude] = match;
    const offset = (magnitude !== undefined) ? parseInt(magnitude) * ((sign === "-") ? -1 : 1) : 0;
    return { register, offset, indirect: open !== undefined };
}

function parseSampleLength(length: SampleLength) {
    const max = (typeof length === "number") ? length : length.max;
    if (max < 1 || max > MAX_SAMPLE_SIZE) {
        throw new Error(`a sample reads between 1 and ${MAX_SAMPLE_SIZE} bytes`);
    }

    if (typeof length === "number") {
        return { kind: "fixed", max, regIndex: 0, scale: 0 };
    }

    const scale = length.scale ?? 1;
    if (!Number.isInteger(scale) || scale < 1) {
        throw new Error("a sample's length scale is a positive integer");
    }
    return { kind: "register", max, regIndex: registerIndex(length.register), scale };
}

function parseSampleConditions(when: SampleCondition | SampleCondition[] | undefined) {
    const conditions = (when === undefined) ? [] : [when].flat();
    if (conditions.length > MAX_SAMPLE_CONDITIONS) {
        throw new Error(`a sample has at most ${MAX_SAMPLE_CONDITIONS} conditions`);
    }

    const described = Memory.alloc(Math.max(conditions.length, 1) * SAMPLE_CONDITION_SIZE);
    conditions.forEach(({ register, equals }, i) => {
        const regIndex = registerIndex(register);
        const firstGeneralPurpose = (Process.arch === "arm64") ? 3 : 1;
        if (regIndex < firstGeneralPurpose || ["sp", "rsp"].includes(register.toLowerCase())) {
            throw new Error(`a sample's condition cannot be on ${register}`);
        }

        const condition = described.add(i * SAMPLE_CONDITION_SIZE);
        condition.writeU32(regIndex);
        condition.add(8).writePointer(ptr(equals.toString()));
    });
    return { described, count: conditions.length };
}

function checkPatchable(spec: PatchSpec) {
    const insn = Instruction.parse(spec.address);
    const { mnemonic } = insn;
    const groups = insn.groups as string[];
    const isConditionalBranch = (Process.arch === "arm64")
        ? /^(b\.|cbn?z$|tbn?z$)/.test(mnemonic)
        : mnemonic.startsWith("j") && mnemonic !== "jmp";

    switch (spec.type) {
        case "set-register": {
            const index = registerIndex(spec.register);
            if (index === 0 || spec.register.toLowerCase() === "sp" || spec.register.toLowerCase() === "rsp") {
                throw new Error("cannot set pc or sp");
            }
            break;
        }
        case "skip":
            if (groups.includes("return") || groups.includes("ret") ||
                    (groups.includes("jump") && !isConditionalBranch && !groups.includes("call"))) {
                throw new Error(`cannot skip ${insn}: it has nowhere to fall through to`);
            }
            break;
        case "branch":
            if (!isConditionalBranch) {
                throw new Error(`${insn} is not a conditional branch`);
            }
            break;
    }
}

function registerIndex(name: string): number {
    const index = getRegisterIndices()[name.toLowerCase()];
    if (index === undefined) {
        throw new Error(`unsupported register: ${name}`);
    }
    return index;
}

const getRegisterIndices = memoize(_getRegisterIndices);

function _getRegisterIndices(): Record<string, number> {
    const indices: Record<string, number> = {};
    if (Process.arch === "arm64") {
        ["pc", "sp", "nzcv"].forEach((name, i) => { indices[name] = i; });
        for (let i = 0; i !== 29; i++) {
            indices[`x${i}`] = 3 + i;
        }
        indices.fp = indices.x29 = 32;
        indices.lr = indices.x30 = 33;
    } else {
        ["rip", "r15", "r14", "r13", "r12", "r11", "r10", "r9", "r8", "rdi", "rsi", "rbp", "rsp", "rbx", "rdx", "rcx", "rax"]
            .forEach((name, i) => { indices[name] = i; });
    }
    return indices;
}

function getRegion(buffer: TraceBuffer): NativePointer {
    const region = regions.get(buffer);
    if (region === undefined) {
        throw new Error("a session can only write to a buffer created in this process");
    }
    return region;
}

interface AllocatedRegion {
    base: NativePointer;
    fd: number | null;
}

function allocateRegion(size: number): AllocatedRegion {
    return (Process.platform === "linux")
        ? allocateSharedRegion(size)
        : { base: allocatePrivateRegion(size), fd: null };
}

function allocateSharedRegion(size: number): AllocatedRegion {
    const api = getPosixApi();

    const fd = api.syscall(memfdCreateSyscall(), Memory.allocUtf8String("itrace-buffer"), MFD_CLOEXEC).value;
    if (fd === -1) {
        throw new Error("unable to allocate trace buffer");
    }

    if (api.ftruncate(fd, size).value !== 0) {
        api.close(fd);
        throw new Error("unable to allocate trace buffer");
    }

    const mapped = api.mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (mapped.value.equals(MAP_FAILED)) {
        api.close(fd);
        throw new Error("unable to allocate trace buffer");
    }

    return { base: mapped.value, fd };
}

function memfdCreateSyscall(): number {
    const number = MEMFD_CREATE_SYSCALLS[Process.arch];
    if (number === undefined) {
        throw new Error(`shared trace buffers are not supported on ${Process.arch}`);
    }
    return number;
}

function allocatePrivateRegion(size: number): NativePointer {
    const mapAnonymous = (Process.platform === "darwin") ? 0x1000 : 0x20;
    const mapped = getPosixApi().mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | mapAnonymous, -1, 0);
    if (mapped.value.equals(MAP_FAILED)) {
        throw new Error("unable to allocate trace buffer");
    }
    return mapped.value;
}

function _getBackend(): CModule {
    const onEnd = new NativeCallback(handle => {
        endHandlers.get(handle.toString())?.();
    }, "void", ["pointer"]);
    const cm = new CModule(backend.code, {
        on_end: onEnd,
        munmap: Module.getGlobalExportByName("munmap"),
    });
    installWriteImpl(cm);
    return cm;
}

function installWriteImpl(cm: CModule) {
    const size = cm.itrace_write_impl_size.readU32();
    const code = cm.itrace_write_impl_code.readByteArray(size)!;
    const impl = Memory.alloc(Process.pageSize);
    Memory.patchCode(impl, size, p => {
        p.writeByteArray(code);
    });
    cm.itrace_write_impl.writePointer(impl.sign());
    Object.defineProperty(cm, "$writeImpl", { value: impl });
}

function _getBackendDigest(): string {
    return Checksum.compute("sha256", backend.code);
}

interface BackendApi {
    itrace_region_new(buffer: NativePointer, size: number): NativePointer;
    itrace_region_free(region: NativePointer): void;
    itrace_session_new(region: NativePointer, endAddress: NativePointer, registers: number): NativePointer;
    itrace_session_free(session: NativePointer): void;
    itrace_session_set_scope(session: NativePointer, selection: number, execution: number, ranges: NativePointer,
        count: number): void;
    itrace_session_set_stack(session: NativePointer, base: NativePointer, top: NativePointer): void;
    itrace_session_add_register_sample(session: NativePointer, address: NativePointer, sampledRegisters: UInt64): number;
    itrace_session_add_memory_sample(session: NativePointer, site: number, address: NativePointer, regIndex: number,
        offset: number, source: number, read: number, size: number, length: number, lengthRegIndex: number,
        lengthScale: number, conditions: NativePointer, numConditions: number): number;
    itrace_session_add_patch(session: NativePointer, address: NativePointer, kind: number, regIndex: number, value: UInt64,
        outcome: number, callout: NativePointer, calloutData: NativePointer): number;
    itrace_session_remove_probe(session: NativePointer, id: number, address: NativePointer): number;
    itrace_session_find_blocks(session: NativePointer, address: NativePointer, starts: NativePointer,
        capacity: number): number;
    itrace_session_find_syscall_blocks(session: NativePointer, starts: NativePointer, capacity: number): number;
}

function _getBackendApi(): BackendApi {
    const cm = getBackend();
    const NF = NativeFunction;
    return {
        itrace_region_new: new NF(cm.itrace_region_new, "pointer", ["pointer", "size_t"], nativeOpts),
        itrace_region_free: new NF(cm.itrace_region_free, "void", ["pointer"], nativeOpts),
        itrace_session_new: new NF(cm.itrace_session_new, "pointer", ["pointer", "pointer", "uint"], nativeOpts),
        itrace_session_free: new NF(cm.itrace_session_free, "void", ["pointer"], nativeOpts),
        itrace_session_set_scope: new NF(cm.itrace_session_set_scope, "void",
            ["pointer", "uint", "uint", "pointer", "uint"], nativeOpts),
        itrace_session_set_stack: new NF(cm.itrace_session_set_stack, "void", ["pointer", "pointer", "pointer"], nativeOpts),
        itrace_session_add_register_sample: new NF(cm.itrace_session_add_register_sample, "uint32",
            ["pointer", "pointer", "uint64"], nativeOpts),
        itrace_session_add_memory_sample: new NF(cm.itrace_session_add_memory_sample, "uint32",
            ["pointer", "uint", "pointer", "uint32", "int64", "uint", "uint", "uint32", "uint", "uint32", "uint32", "pointer",
                "uint32"], nativeOpts),
        itrace_session_add_patch: new NF(cm.itrace_session_add_patch, "uint32",
            ["pointer", "pointer", "uint", "uint32", "uint64", "uint", "pointer", "pointer"], nativeOpts),
        itrace_session_remove_probe: new NF(cm.itrace_session_remove_probe, "bool", ["pointer", "uint32", "pointer"], nativeOpts),
        itrace_session_find_blocks: new NF(cm.itrace_session_find_blocks, "uint",
            ["pointer", "pointer", "pointer", "uint"], nativeOpts),
        itrace_session_find_syscall_blocks: new NF(cm.itrace_session_find_syscall_blocks, "uint",
            ["pointer", "pointer", "uint"], nativeOpts),
    } as BackendApi;
}

function _getReadImpl(): NativeFunction<number | UInt64, [NativePointerValue, NativePointerValue, number, NativePointerValue, NativePointerValue]> {
    const cm = new CModule(reader.code);
    const read = new NativeFunction(cm.itrace_buffer_read, "size_t", ["pointer", "pointer", "size_t", "pointer", "pointer"], nativeOpts);
    Object.defineProperty(read, "$cm", { value: cm });
    return read;
}

function roundUpToWordSize(size: number) {
    const offset = size % 8;
    return (offset === 0)
        ? size
        : size + (8 - offset);
}

function roundUpToPageSize(size: number) {
    const { pageSize } = Process;
    const offset = size % pageSize;
    return (offset === 0)
        ? size
        : size + (pageSize - offset);
}

interface PosixApi {
    mmap(address: NativePointerValue, size: number, protection: number, flags: number, fd: number,
        offset: number): UnixSystemFunctionResult<NativePointer>;
    munmap(address: NativePointerValue, size: number): number;
    open(path: NativePointerValue, flags: number): UnixSystemFunctionResult<number>;
    close(fd: number): number;
    ftruncate(fd: number, size: number): UnixSystemFunctionResult<number>;
    syscall(number: number, name: NativePointerValue, flags: number): UnixSystemFunctionResult<number>;
}

function _getPosixApi(): PosixApi {
    const SF = SystemFunction;
    const NF = NativeFunction;

    return makeApi<PosixApi>([
        ["mmap", SF, "pointer", ["pointer", "size_t", "int", "int", "int", "long"]],
        ["munmap", NF, "int", ["pointer", "size_t"]],
        ["open", SF, "int", ["pointer", "int"]],
        ["close", NF, "int", ["int"]],
        ["ftruncate", SF, "int", ["int", "long"]],
        ["syscall", SF, "int", ["long", "...", "pointer", "uint"]],
    ]);
}

interface DarwinApi {
    mach_task_self(): number;
    mach_port_deallocate(targetTask: number, name: number): number;
    task_for_pid(targetTask: number, pid: number, taskBuf: NativePointerValue): number;
    mach_vm_remap(
        targetTask: number,
        targetAddress: NativePointerValue,
        size: number | UInt64,
        mask: number | UInt64,
        flags: number,
        sourceTask: number,
        sourceAddress: number | UInt64,
        copy: number,
        curProtection: NativePointerValue,
        maxProtection: NativePointerValue,
        inheritance: number,
    ): number;
    mach_vm_deallocate(targetTask: number, address: number | UInt64, size: number | UInt64): number;
}

function _getDarwinApi(): DarwinApi {
    const NF = NativeFunction;

    return makeApi<DarwinApi>([
        ["mach_task_self", () => {
            const port = Module.getGlobalExportByName("mach_task_self_").readU32();
            return () => port;
        }],
        ["mach_port_deallocate", NF, "int", ["uint", "uint"]],
        ["task_for_pid", NF, "int", ["uint", "int", "pointer"]],
        ["mach_vm_remap", NF, "int", ["uint", "pointer", "size_t", "size_t", "int", "uint", "uint64", "uint", "pointer",
            "pointer", "uint"]],
        ["mach_vm_deallocate", NF, "int", ["uint", "uint64", "uint64"]],
    ]);
}

function deallocateDarwinRegion(base: NativePointer, size: number) {
    const api = getDarwinApi();
    api.mach_vm_deallocate(api.mach_task_self(), uint64(base.toString()), size);
}

function checkKernResult(name: string, kr: number) {
    if (kr !== KERN_SUCCESS) {
        throw new Error(`${name}() failed (kr=${kr})`);
    }
}

type ApiSpec = ApiSpecEntry[];
type ApiSpecEntry = ApiFuncEntry | ApiVarEntry;
type ApiFuncEntry = [
    name: string,
    ctor: SystemFunctionConstructor | NativeFunctionConstructor,
    retType: NativeFunctionReturnType,
    argTypes: NativeFunctionArgumentType[]
];
type ApiVarEntry = [
    name: string,
    resolver: () => any,
];

function makeApi<T>(spec: ApiSpec): T {
    return spec.reduce((api, entry) => {
        addApiPlaceholder(api, entry);
        return api;
    }, {} as T);
}

const nativeOpts: NativeFunctionOptions = { exceptions: "propagate" };

function addApiPlaceholder<T>(api: T, entry: ApiSpecEntry): void {
    const [name] = entry;
    Object.defineProperty(api, name, {
        configurable: true,
        get() {
            let impl = null;

            if (entry.length === 2) {
                const [, resolve] = entry;
                impl = resolve();
            } else {
                const [, Ctor, retType, argTypes] = entry;

                const address = Module.findGlobalExportByName(name);
                if (address !== null)
                    impl = new Ctor(address, retType, argTypes, nativeOpts);
            }

            Object.defineProperty(api, name, { value: impl });

            return impl;
        }
    });
}

function memoize<T>(compute: Compute<T>): Compute<T> {
    let value: T;
    let computed = false;

    return function (...args) {
        if (!computed) {
            value = compute(...args);
            computed = true;
        }

        return value;
    };
}

type Compute<T> = (...args: any[]) => T;
