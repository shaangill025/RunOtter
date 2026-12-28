/**
 * A program whose first thread ended, for the tests of N1. The image has no compiler, so its machine code is here:
 *
 *     fd = open("hidden", O_RDWR | O_CREAT, 0600); unlink("hidden");
 *     memory = mmap(NULL, 0x110000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
 *     clone(CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM, memory + 0x110000);
 *     // The first thread: the system call `exit`, which ends only this thread.
 *     // The second thread: 40 times write(fd, memory, 1 MiB), and then nanosleep(100 s) for ever.
 */
const CODE = {
  arm64: { machine: 183, code: "YAyAkuEFABBCCIDSAzCA0ggHgNIBAADU8wMAqmAMgJIBBQAQAgCA0mgEgNIBAADUAACA0iECoNJiAIDSQwSA0gQAgJIFAIDSyBuA0gEAANT0AwCqAOCB0qAAoPKBQkSRAgCA0gMAgNIEAIDSiBuA0gEAANSAAAC0AACA0qgLgNIBAADUFQWA0uADE6rhAxSqAgKg0ggIgNIBAADUtQYA8UH//1SJDIDS6X+/qeADAJEBAIDSqAyA0gEAANT6//8XaGlkZGVuAA==" },
  x64: { machine: 62, code: "SMfHnP///0iNNakAAAC6QgAAAEG6gAEAALgBAQAADwVJicRIx8ec////SI01hgAAADHSuAcBAAAPBTH/vgAAEQC6AwAAAEG6IgAAAEnHwP////9FMcm4CQAAAA8FSYnFvwAPBQBJjbUAABEAMdJFMdJFMcC4OAAAAA8FhcB0CTH/uDwAAAAPBUG+KAAAAEyJ50yJ7roAABAAuAEAAAAPBUH/znXpagBqZEiJ5zH2uCMAAAAPBevuaGlkZGVuAA==" },
};

/** A shell command that writes the program to `./ghost`. The computer of the test has the processor of the container. */
export function makeGhost(): string {
  const { machine, code } = process.arch === "arm64" ? CODE.arm64 : CODE.x64, text = Buffer.from(code, "base64");
  const h = Buffer.alloc(120), at = 0x40_0000n;
  h.write("\x7fELF\x02\x01\x01", "latin1");
  h.writeUInt16LE(2, 16); // An executable file with fixed addresses.
  h.writeUInt16LE(machine, 18);
  h.writeUInt32LE(1, 20);
  h.writeBigUInt64LE(at + 120n, 24);
  h.writeBigUInt64LE(64n, 32);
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
