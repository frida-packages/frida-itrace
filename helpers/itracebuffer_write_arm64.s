.text
.align 2

; Hand-written arm64 record write, following itrace_buffer_write() in
; itracebuffer.c. Called with BL from Stalker-generated code, which has
; saved x27 and lr, so it preserves every other register and NZCV.
;
; x28 = session
;
; Session offsets:
;   buffer:       0x00
;   pending_size: 0x08
;   spill:        0x28
;   log_buf:      0x70
;
; Buffer offsets:
;   tail:     0x00
;   lost:     0x10
;   capacity: 0x28
;   overrun:  0x38
;   head:     0x40
;   data:     0x80

_itrace_buffer_write:
  stp x0, x1, [x28, 0x28]
  stp x2, x3, [x28, 0x38]
  stp x4, x5, [x28, 0x48]
  stp x6, x7, [x28, 0x58]
  mrs x7, nzcv
  str x7, [x28, 0x68]

  ldr x0, [x28]               ; buffer
  ldr x1, [x28, 0x08]         ; size
  ldr x2, [x0]                ; tail
  ldr x3, [x0, 0x28]          ; capacity
  add x4, x0, 0x40
  ldar x4, [x4]               ; head
  ldr w5, [x0, 0x38]          ; overrun
  add x7, x2, x1              ; new tail
  cmp w5, 1
  b.eq .Ldrop_oldest
  b.hi .Lwait
  sub x5, x7, x4
  cmp x5, x3
  b.ls .Lcopy
.Llose:
  ldr x5, [x0, 0x10]
  add x5, x5, 1
  str x5, [x0, 0x10]          ; lost++
  b .Lbeach

.Lwait:
  mov x6, 0x800000000         ; patience
.Lwait_for_room:
  sub x5, x7, x4
  cmp x5, x3
  b.ls .Lcopy
  add x4, x0, 0x40
  ldar x4, [x4]               ; head
  subs x6, x6, 1
  b.ne .Lwait_for_room
  str wzr, [x0, 0x38]         ; overrun = drop-newest
  b .Llose

.Ldrop_oldest:
  mov x6, x4                  ; claimed from
  mov x27, 0                  ; discarded
.Lmake_room:
  sub x5, x7, x4
  cmp x5, x3
  b.ls .Lroom_made
  udiv x5, x4, x3
  msub x5, x5, x3, x4
  add x5, x0, x5
  ldr x5, [x5, 0x80]          ; header of the oldest record
  lsr x5, x5, 48
  and x5, x5, 0xfff8          ; its size
  add x4, x4, x5
  add x27, x27, 1
  b .Lmake_room
.Lclaim_lost:
  clrex
  mov x4, x1                  ; the reader moved head first
  sub x1, x7, x2              ; size
  b .Ldrop_oldest
.Lroom_made:
  cbz x27, .Lcopy
  add x5, x0, 0x40
.Lclaim:
  ldaxr x1, [x5]
  cmp x1, x6
  b.ne .Lclaim_lost
  stlxr w1, x4, [x5]          ; head = end of the discarded records
  cbnz w1, .Lclaim
  dmb ish
  ldr x5, [x0, 0x10]
  add x5, x5, x27
  str x5, [x0, 0x10]          ; lost += discarded
  sub x1, x7, x2              ; size

.Lcopy:
  udiv x5, x2, x3
  msub x5, x5, x3, x2         ; tail % capacity
  add x4, x28, 0x70           ; log_buf
  sub x6, x3, x5
  cmp x1, x6
  csel x6, x1, x6, ls         ; first part
  add x5, x0, x5
  add x5, x5, 0x80
.Lcopy_first:
  cbz x6, .Lcopy_second
  ldr x27, [x4], 8
  str x27, [x5], 8
  sub x6, x6, 8
  sub x1, x1, 8
  b .Lcopy_first
.Lcopy_second:
  add x5, x0, 0x80
.Lcopy_second_loop:
  cbz x1, .Lpublish
  ldr x27, [x4], 8
  str x27, [x5], 8
  sub x1, x1, 8
  b .Lcopy_second_loop
.Lpublish:
  stlr x7, [x0]               ; tail = new tail

.Lbeach:
  ldr x7, [x28, 0x68]
  msr nzcv, x7
  ldp x6, x7, [x28, 0x58]
  ldp x4, x5, [x28, 0x48]
  ldp x2, x3, [x28, 0x38]
  ldp x0, x1, [x28, 0x28]
  ret
