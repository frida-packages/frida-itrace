import * as backend from "./backend.js";
import * as reader from "./reader.js";

import EventEmitter from "events";
import type { TypedEmitter } from "tiny-typed-emitter";

const BUFFER_HEADER_SIZE = 128;
const BUFFER_OFFSET_LOST = 16;
const BUFFER_OFFSET_EVENTS_WAITING = 32;
const BUFFER_OFFSET_CAPACITY = 40;
const BUFFER_OFFSET_EVENT_CAPACITY = 48;
const BUFFER_OFFSET_OVERRUN = 56;

const MIN_CAPACITY = 64 * 1024;

const OVERRUN_POLICIES: OverrunPolicy[] = ["drop-newest", "drop-oldest"];

const PROT_READ = 1;
const PROT_WRITE = 2;
const MAP_PRIVATE = 2;
const MAP_FAILED = ptr("0xffffffffffffffff");

const KERN_SUCCESS = 0;
const VM_FLAGS_ANYWHERE = 1;
const VM_INHERIT_NONE = 2;

const getBackend = memoize(_getBackend);
const getBackendApi = memoize(_getBackendApi);
const getReadImpl = memoize(_getReadImpl);
const getPosixApi = memoize(_getPosixApi);
const getDarwinApi = memoize(_getDarwinApi);

const regions = new WeakMap<TraceBuffer, NativePointer>();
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
    #threadId: number | undefined;
    #listener: InvocationListener | undefined;

    constructor(public strategy: TraceStrategy, public buffer: TraceBuffer) {
        const api = getBackendApi();

        const endAddress = (strategy.type === "range") ? strategy.end : NULL;
        this.#handle = new SessionHandle(api.itrace_session_new(getRegion(buffer), endAddress), buffer);
    }

    open() {
        const { strategy } = this;
        if (strategy.type === "thread") {
            this.#followThread(strategy.threadId);
        } else {
            const session = this;
            this.#listener = Interceptor.attach(strategy.start, function () {
                if (session.#threadId === undefined) {
                    session.#followThread(this.threadId);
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

    #followThread(threadId: number) {
        this.#threadId = threadId;
        endHandlers.set(this.#handle.toString(), this.#onEnd);
        Stalker.follow(threadId, {
            transform: getBackend().transform,
            data: this.#handle,
        });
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

class SessionHandle extends NativePointer {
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
        return JSON.stringify({ pid, regionBase, regionSize });
    }

    get overrun(): OverrunPolicy {
        return OVERRUN_POLICIES[this.regionBase.add(BUFFER_OFFSET_OVERRUN).readU32()];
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

        const nativeBuffer = allocateRegion(regionSize);
        nativeBuffer.add(BUFFER_OFFSET_CAPACITY).writeU64(capacity);
        nativeBuffer.add(BUFFER_OFFSET_EVENT_CAPACITY).writeU64(eventCapacity);
        nativeBuffer.add(BUFFER_OFFSET_OVERRUN).writeU32(OVERRUN_POLICIES.indexOf(overrun));

        const api = getBackendApi();
        const region = api.itrace_region_new(nativeBuffer, regionSize);
        const buffer = new TraceBuffer(nativeBuffer, regionSize, () => api.itrace_region_free(region));
        regions.set(buffer, region);
        return buffer;
    }

    static open(location: string): TraceBuffer {
        if (Process.platform !== "darwin") {
            throw new Error("shared memory is only supported on Darwin for now");
        }

        const { pid, regionBase, regionSize } = JSON.parse(location);

        const api = getDarwinApi();
        const self = api.mach_task_self();

        const taskBuf = Memory.alloc(4);
        checkKernResult("task_for_pid", api.task_for_pid(self, pid, taskBuf));

        const task = taskBuf.readU32();
        try {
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
                    uint64(regionBase),
                    0,
                    curProtection,
                    maxProtection,
                    VM_INHERIT_NONE));
            const localRegionBase = ptr(targetAddress.readU64().toString());

            return new TraceBuffer(localRegionBase, regionSize,
                deallocateDarwinRegion.bind(null, localRegionBase, regionSize));
        } finally {
            api.mach_port_deallocate(self, task);
        }
    }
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
     * (`drop-newest`, the default), or as many of the oldest unread records as
     * it takes (`drop-oldest`).
     */
    overrun?: OverrunPolicy;
}

export type OverrunPolicy = "drop-newest" | "drop-oldest";

export class TraceBufferReader {
    #chunk: NativePointer;
    #records: NativePointer;
    #chunkSize: number;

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
        const n = getReadImpl()(this.buffer.regionBase, this.#chunk, this.#chunkSize, this.#records) as number;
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

function getRegion(buffer: TraceBuffer): NativePointer {
    const region = regions.get(buffer);
    if (region === undefined) {
        throw new Error("a session can only write to a buffer created in this process");
    }
    return region;
}

function allocateRegion(size: number): NativePointer {
    const api = getPosixApi();
    const mapAnonymous = (Process.platform === "darwin") ? 0x1000 : 0x20;
    const base = api.mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | mapAnonymous, -1, 0);
    if (base.equals(MAP_FAILED)) {
        throw new Error("unable to allocate trace buffer");
    }
    return base;
}

function _getBackend(): CModule {
    const onEnd = new NativeCallback(handle => {
        endHandlers.get(handle.toString())?.();
    }, "void", ["pointer"]);
    return new CModule(backend.code, {
        on_end: onEnd,
        munmap: Module.getGlobalExportByName("munmap"),
    });
}

interface BackendApi {
    itrace_region_new(buffer: NativePointer, size: number): NativePointer;
    itrace_region_free(region: NativePointer): void;
    itrace_session_new(region: NativePointer, endAddress: NativePointer): NativePointer;
    itrace_session_free(session: NativePointer): void;
}

function _getBackendApi(): BackendApi {
    const cm = getBackend();
    const NF = NativeFunction;
    return {
        itrace_region_new: new NF(cm.itrace_region_new, "pointer", ["pointer", "size_t"], nativeOpts),
        itrace_region_free: new NF(cm.itrace_region_free, "void", ["pointer"], nativeOpts),
        itrace_session_new: new NF(cm.itrace_session_new, "pointer", ["pointer", "pointer"], nativeOpts),
        itrace_session_free: new NF(cm.itrace_session_free, "void", ["pointer"], nativeOpts),
    } as BackendApi;
}

function _getReadImpl(): NativeFunction<number | UInt64, [NativePointerValue, NativePointerValue, number, NativePointerValue]> {
    const cm = new CModule(reader.code);
    const read = new NativeFunction(cm.itrace_buffer_read, "size_t", ["pointer", "pointer", "size_t", "pointer"], nativeOpts);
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
    mmap(address: NativePointerValue, size: number, protection: number, flags: number, fd: number, offset: number): NativePointer;
}

function _getPosixApi(): PosixApi {
    return makeApi<PosixApi>([
        ["mmap", NativeFunction, "pointer", ["pointer", "size_t", "int", "int", "int", "int64"]],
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
