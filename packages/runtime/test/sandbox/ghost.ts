/**
 * A program whose first thread ended, for the tests of the meter and of the end of the processes. The image has no
 * compiler, so its machine code is here:
 *
 *     fd = open("hidden", O_RDWR | O_CREAT, 0600); unlink("hidden");
 *     memory = mmap(NULL, 0x110000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
 *     // For each argument, one thread that only sleeps. Its flags come from the field `e_flags` of this file.
 *     while (--argc > 0) clone(flags, memory + 0x110000);
 *     clone(CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM, memory + 0x110000);
 *     // The first thread: the system call `exit`, which ends only this thread.
 *     // The last thread: 40 times write(fd, memory, 1 MiB), and then nanosleep(100 s) for ever.
 */
const CODE = {
  arm64: { machine: 183, code: "YAyAkmEHABBCCIDSAzCA0ggHgNIBAADU8wMAqmAMgJKBBgAQAgCA0mgEgNIBAADUAACA0iECoNJiAIDSQwSA0gQAgJIFAIDSyBuA0gEAANT0AwCqiQyA0pYCRJHJfgCp9wNA+RgIoNIYM0C59wYA8aAAAFTgAxiqFwAAlCACALT7//8XAOCB0qAAoPISAACUgAAAtAAAgNKoC4DSAQAA1BUFgNLgAxOq4QMUqgICoNIICIDSAQAA1LUGAPFB//9U4AMWqgEAgNKoDIDSAQAA1Pz//xeBQkSRAgCA0gMAgNIEAIDSiBuA0gEAANTAA1/WaGlkZGVuAA==" },
  x64: { machine: 62, code: "SMfHnP///0iNNeMAAAC6QgAAAEG6gAEAALgBAQAADwVJicRIx8ec////SI01wAAAADHSuAcBAAAPBTH/vgAAEQC6AwAAAEG6IgAAAEnHwP////9FMcm4CQAAAA8FSYnFSceFAAAQAGQAAABIixwkiywlMABAAEj/y3QfSInvSY21AAARADHSRTHSRTHAuDgAAAAPBYXAdEfr3L8ADwUASY21AAARADHSRTHSRTHAuDgAAAAPBYXAdAkx/7g8AAAADwVBvigAAABMiedMie66AAAQALgBAAAADwVB/8516UmNvQAAEAAx9rgjAAAADwXr7mhpZGRlbgA=" },
};

const THREAD = 0x5_0f00, CLONE_FILES = 0x400;

/**
 * A shell command that writes the program to `./ghost`. The computer of the test has the processor of the container.
 * `own_files`: each thread that sleeps has its own list of open files.
 */
export function makeGhost({ own_files = false } = {}): string {
  const { machine, code } = process.arch === "arm64" ? CODE.arm64 : CODE.x64, text = Buffer.from(code, "base64");
  const h = Buffer.alloc(120), at = 0x40_0000n;
  h.write("\x7fELF\x02\x01\x01", "latin1");
  h.writeUInt16LE(2, 16); // An executable file with fixed addresses.
  h.writeUInt16LE(machine, 18);
  h.writeUInt32LE(1, 20);
  h.writeBigUInt64LE(at + 120n, 24);
  h.writeBigUInt64LE(64n, 32);
  h.writeUInt32LE(own_files ? THREAD - CLONE_FILES : THREAD, 48);
  h.writeUInt16LE(64, 52);
  h.writeUInt16LE(56, 54);
  h.writeUInt16LE(1, 56);
  // One part, which is loaded to read and to execute.
  h.writeUInt32LE(1, 64);
  h.writeUInt32LE(5, 68);
  h.writeBigUInt64LE(at, 80);
  h.writeBigUInt64LE(at, 88);
  h.writeBigUInt64LE(BigInt(120 + text.length), 96);
  h.writeBigUInt64LE(BigInt(120 + text.length), 104);
  h.writeBigUInt64LE(0x1_0000n, 112);
  return `echo ${Buffer.concat([h, text]).toString("base64")} | base64 -d > ghost && chmod +x ghost`;
}
