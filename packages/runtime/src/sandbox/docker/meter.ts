// @req SBX-4
/**
 * The program of the meter. It measures a container that continues to operate, so each question has its own answer:
 *
 * - `size <length> <blocks> <names>`, one second after the last one: the size of the files by their length, the size by
 *   their blocks, and the number of names. A hard link counts for each name, because the archive has its content each time.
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

my $parent = $$;
defined(my $child = fork) or fail("fork: $!");
if ($child == 0) {
  while (getppid() == $parent) {
    my $b = "\0" x 256;
    syscall($statfs, $place, $b) == 0 or fail("the free space: $!");
    my @s = unpack "q10", $b;
    printf "free %.0f\n", $s[4] * $s[9];
    select undef, undef, undef, 0.25;
  }
  exit;
}

my $dev = (stat $place)[0];
$SIG{ALRM} = sub { fail("no size in $limit seconds" . ($refused ? ", a process cannot be read" : "")) };
for (my $end = time + $seconds; time < $end; sleep 1) {
  alarm $limit;
  my ($length, $blocks, $n) = (0, 0, 0);
  my $add = sub { $length += $_[7]; $blocks += $_[12]; $n++ };
  my @folders = ($place);
  while (defined(my $folder = pop @folders)) {
    each_name($folder, "a folder", sub {
      my @s = lstat $_[0] or return gone("a file");
      $add->(@s);
      push @folders, $_[0] if S_ISDIR($s[2]);
    });
  }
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
  printf "size %.0f %.0f %d\n", $length, $blocks * 512, $n;
  alarm 0;
}
`;

/** One measurement needs much less. With more, the agent could write for a long time with no limit, so the container stops. */
const SIZE_SECONDS = 5;

export const meterCommand = (place: string, seconds: number): readonly string[] => ["perl", "-e", PROGRAM, "--", place, String(seconds), String(SIZE_SECONDS)];

/** `undefined`: the line is not a measurement, so the size is not known. */
export function readMeterLine(line: string): { readonly free: number } | { readonly size: number } | undefined {
  const free = /^free (\d+)$/.exec(line), size = /^size (\d+) (\d+) (\d+)$/.exec(line);
  if (free !== null) return { free: Number(free[1]) };
  // A file with no content also uses space.
  return size === null ? undefined : { size: Math.max(Number(size[1]), Number(size[2])) + 512 * Number(size[3]) };
}
