.intel_syntax noprefix
.text

# Hand-written x86_64 record write, following itrace_buffer_write() in
# itracebuffer.c. Called with CALL from Stalker-generated code, which has
# saved rax and skipped the red zone, so it preserves every other register
# and the flags. Flags are captured with LAHF+SETO and restored with
# ADD+SAHF, as PUSHFQ/POPFQ are slow.
#
# r15 = session
#
# Session offsets:
#   buffer:       0x00
#   pending_size: 0x08
#   spill:        0x28
#   log_buf:      0x70
#
# Buffer offsets:
#   tail:     0x00
#   lost:     0x10
#   capacity: 0x28
#   overrun:  0x38
#   head:     0x40
#   data:     0x80

_itrace_buffer_write:
  mov [r15 + 0x28], rcx
  mov [r15 + 0x30], rdx
  mov [r15 + 0x38], rsi
  mov [r15 + 0x40], rdi
  mov [r15 + 0x48], r8
  mov [r15 + 0x50], r9
  mov [r15 + 0x58], r10
  mov [r15 + 0x60], r11

  lahf
  seto al
  mov [r15 + 0x68], rax

  mov rdi, [r15]                       # buffer
  mov rcx, [r15 + 0x08]                # size
  mov rsi, [rdi]                       # tail
  mov r8, [rdi + 0x28]                 # capacity
  mov r9, [rdi + 0x40]                 # head
  lea r10, [rsi + rcx]                 # new tail
  cmp dword ptr [rdi + 0x38], 1
  je .Ldrop_oldest
  ja .Lwait
  mov rax, r10
  sub rax, r9
  cmp rax, r8
  jbe .Lcopy
.Llose:
  add qword ptr [rdi + 0x10], 1        # lost++
  jmp .Lbeach

.Lwait:
  mov r11, 0x800000000                 # patience
.Lwait_for_room:
  mov rax, r10
  sub rax, r9
  cmp rax, r8
  jbe .Lcopy
  mov r9, [rdi + 0x40]                 # head
  sub r11, 1
  jnz .Lwait_for_room
  mov dword ptr [rdi + 0x38], 0        # overrun = drop-newest
  jmp .Llose

.Ldrop_oldest:
  mov rcx, r9                          # claimed from
  xor r11d, r11d                       # discarded
.Lmake_room:
  mov rax, r10
  sub rax, r9
  cmp rax, r8
  jbe .Lroom_made
  mov rax, r9
  xor edx, edx
  div r8
  mov rax, [rdi + rdx + 0x80]          # header of the oldest record
  shr rax, 48
  and eax, 0xfff8                      # its size
  add r9, rax
  add r11, 1
  jmp .Lmake_room
.Lclaim_lost:
  mov r9, rax                          # the reader moved head first
  jmp .Ldrop_oldest
.Lroom_made:
  test r11, r11
  jz .Lsize
  mov rax, rcx
  lock cmpxchg [rdi + 0x40], r9        # head = end of the discarded records
  jne .Lclaim_lost
  add [rdi + 0x10], r11                # lost += discarded
.Lsize:
  mov rcx, r10
  sub rcx, rsi                         # size

.Lcopy:
  mov rax, rsi
  xor edx, edx
  div r8                               # tail % capacity
  lea r9, [r15 + 0x70]                 # log_buf
  mov rax, r8
  sub rax, rdx
  cmp rcx, rax
  cmovb rax, rcx                       # first part
  lea rdx, [rdi + rdx + 0x80]
  sub rcx, rax
.Lcopy_first:
  test rax, rax
  jz .Lcopy_second
  mov r11, [r9]
  mov [rdx], r11
  add r9, 8
  add rdx, 8
  sub rax, 8
  jmp .Lcopy_first
.Lcopy_second:
  lea rdx, [rdi + 0x80]
.Lcopy_second_loop:
  test rcx, rcx
  jz .Lpublish
  mov r11, [r9]
  mov [rdx], r11
  add r9, 8
  add rdx, 8
  sub rcx, 8
  jmp .Lcopy_second_loop
.Lpublish:
  mov [rdi], r10                       # tail = new tail

.Lbeach:
  mov rax, [r15 + 0x68]
  add al, 0x7f
  sahf

  mov r11, [r15 + 0x60]
  mov r10, [r15 + 0x58]
  mov r9, [r15 + 0x50]
  mov r8, [r15 + 0x48]
  mov rdi, [r15 + 0x40]
  mov rsi, [r15 + 0x38]
  mov rdx, [r15 + 0x30]
  mov rcx, [r15 + 0x28]
  ret
