// @req SBX-4
/**
 * The program of the meter. It measures a container that continues to operate, so each question has its own answer:
 *
 * - `size <length> <blocks> <names> <free>`, one second after the last one: the size of the files by their length, the
 *   size by their blocks, the number of names, and then the free space. A hard link counts for each name, because the
 *   archive has its content each time.
 * - `exact ...`, the same, immediately after a line on the standard input. The harness sends it when the container is
 *   frozen. A file or a folder that moves can hide from each other measurement, so the harness does not trust those alone.
 * - `free <bytes>`, four times each second, from a second process: a long measurement of the size does not delay it.
 * - `error: <text>`: the size is not known. Only a name that disappeared during the measurement is no error.
 *
 * A file that has no name uses space while a thread has it open or mapped. After the end of its first thread, the folder
 * of a process is empty, and a thread can have its own list of open files. So the program examines each thread, but it
 * reads a list or a memory that threads share only one time (`kcmp`). It reads a process immediately when it finds it.
 *
 * With AppArmor, Linux refuses to show a process that Docker starts in the container, until it has the profile of the
 * container. The program reads it again until it can, or until the limit of time stops the container.
 *
 * It is Perl, because the image has it and Node cannot call `kcmp`. It prints no text of the agent.
 */
const PROGRAM = String.raw`
use strict;
use Errno;
use Fcntl qw(:mode);
use POSIX ();
$| = 1;
my ($place, $seconds, $limit) = @ARGV;
sub fail { print "error: $_[0]\n"; exit 1 }
my $refused = 0;
sub gone { return $refused = 1 if $_[0] eq "an open file" && $!{EACCES}; $!{ENOENT} || $!{ESRCH} || $!{ENOTDIR} || fail("$_[0]: $!") }
my $calls = { aarch64 => [272, 43], x86_64 => [312, 137] }->{(POSIX::uname())[4]} or fail("this processor is not known");
my ($kcmp, $statfs) = @$calls;

sub each_name {
  my ($folder, $what, $work) = @_;
  opendir(my $d, $folder) or return gone($what);
  while (1) {
    $! = 0;
    my $name = readdir $d;
    if (!defined $name) { gone($what) if $!; return }
    $work->("$folder/$name", $name) if $name ne "." && $name ne "..";
  }
}

sub free_bytes {
  my $b = "\0" x 256;
  syscall($statfs, $place, $b) == 0 or fail("the free space: $!");
  my @s = unpack "q10", $b;
  return $s[4] * $s[9];
}

# A path can be longer than the kernel accepts in one call.
sub enter {
  for my $part ($_[0] =~ /\G(.{1,4000})(?:\/|\z)/gs) { chdir $part or return 0 }
  return 1;
}

my $parent = $$;
defined(my $child = fork) or fail("fork: $!");
if ($child == 0) {
  while (getppid() == $parent) {
    printf "free %.0f\n", free_bytes();
    select undef, undef, undef, 0.25;
  }
  exit;
}

my $dev = (stat $place)[0];
$SIG{ALRM} = sub { fail("no size in $limit seconds" . ($refused ? ", a process cannot be read" : "")) };
my $kind = "size";
for (my $end = time + $seconds; time < $end;) {
  alarm $limit;
  my ($length, $blocks, $n) = (0, 0, 0);
  my $add = sub { $length += $_[7]; $blocks += $_[12]; $n++ };
  my @folders = ($place);
  while (defined(my $folder = pop @folders)) {
    if (!enter($folder)) { gone("a folder"); next }
    each_name(".", "a folder", sub {
      my @s = lstat $_[0] or return gone("a file");
      $add->(@s);
      push @folders, "$folder/$_[1]" if S_ISDIR($s[2]);
    });
  }
  chdir "/" or fail("the first folder: $!");
  my (@files, @memories, %seen);
  each_name("/proc", "the processes", sub {
    return if $_[1] !~ /^\d+$/;
    each_name("$_[0]/task", "the threads", sub {
      my $thread = $_[1] + 0;
      for ([2, "fd", \@files], [1, "map_files", \@memories]) {
        my ($type, $folder, $known) = @$_;
        next if grep { syscall($kcmp, $thread, $_, $type, 0, 0) == 0 } @$known;
        push @$known, $thread;
        do {
          select undef, undef, undef, 0.02 if $refused;
          $refused = 0;
          each_name("/proc/$thread/$folder", "an open file", sub {
            my @s = stat $_[0] or return gone("an open file");
            $add->(@s) if $s[3] == 0 && $s[0] == $dev && S_ISREG($s[2]) && !$seen{$s[1]}++;
          });
        } while $refused;
      }
    });
  });
  printf "$kind %.0f %.0f %d %.0f\n", $length, $blocks * 512, $n, free_bytes();
  alarm 0;
  vec(my $input = "", fileno(STDIN), 1) = 1;
  $kind = "size";
  if (select($input, undef, undef, 1) > 0) {
    sysread(STDIN, my $line, 100) or exit;
    $kind = "exact";
  }
}
`;

/** One measurement needs much less. With more, the agent could write for a long time with no limit, so the container stops. */
const SIZE_SECONDS = 5;

export const meterCommand = (place: string, seconds: number): readonly string[] => ["perl", "-e", PROGRAM, "--", place, String(seconds), String(SIZE_SECONDS)];

export interface Size { readonly size: number; readonly free: number; readonly exact: boolean }

/** `undefined`: the line is not a measurement, so the size is not known. */
export function readMeterLine(line: string): { readonly free: number } | Size | undefined {
  const free = /^free (\d+)$/.exec(line), size = /^(?:size|(exact)) (\d+) (\d+) (\d+) (\d+)$/.exec(line);
  if (free !== null) return { free: Number(free[1]) };
  // A file with no content also uses space.
  return size === null ? undefined : { size: Math.max(Number(size[2]), Number(size[3])) + 512 * Number(size[4]), free: Number(size[5]), exact: size[1] !== undefined };
}

/**
 * `exact`: the last exact measurement. After it, the agent cannot have used more than the free space that Docker lost.
 * If this can be above the limit, only a new exact measurement shows it: a different program can also have used the space.
 * An eighth of the limit is the smallest step, so that other programs do not cause it all the time.
 */
export const needsExact = (exact: Size, now: Size, limit: number): boolean =>
  exact.free - now.free > limit / 8 && exact.size + exact.free - now.free > limit;
