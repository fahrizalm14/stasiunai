// Core-Perl programs for binary file work the platform has no operation for. All values arrive as arguments or stdin.

/** source, target, limit. Exit code 3: too large. */
export const ARCHIVE_COPY = String.raw`
use strict; use warnings;
my ($from, $to, $limit) = @ARGV;
sysopen(my $in, $from, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or exit 2;
my @info = stat $in;
exit 2 unless S_ISREG($info[2]);
exit 3 if $info[7] > $limit;
sysopen(my $out, $to, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or exit 2;
binmode $in; binmode $out;
my $total = 0;
while (1) {
  my $read = sysread($in, my $buffer, 1 << 20);
  exit 2 unless defined $read;
  last unless $read;
  $total += $read;
  exit 3 if $total > $limit;
  print {$out} $buffer or exit 2;
}
close $out or exit 2;
`;

/** path, offset (negative: from the end), length. Prints start, size and base64 data. */
export const ARCHIVE_RANGE = String.raw`
use strict; use warnings;
my ($path, $offset, $length) = @ARGV;
open(my $in, '<:raw', $path) or exit 2;
my $size = -s $in;
$offset = $size + $offset if $offset < 0;
$offset = 0 if $offset < 0;
$length = $size - $offset if $offset + $length > $size;
exit 2 if $length < 0;
seek($in, $offset, 0) or exit 2;
my $data = '';
while (length($data) < $length) {
  my $read = read($in, $data, $length - length($data), length($data));
  exit 2 unless $read;
}
print $offset, "\n", $size, "\n", encode_base64($data, '');
`;

/** archive, folder; stdin lines: offset packed size crc method executable base64(name). */
export const ARCHIVE_EXTRACT = String.raw`
use strict; use warnings;
my ($path, $root) = @ARGV;
umask 022;
open(my $in, '<:raw', $path) or exit 2;
my %made;
sub folder {
  my ($relative) = @_;
  my $current = $root;
  for my $part (split m{/}, $relative) {
    $current .= '/' . $part;
    next if $made{$current}++;
    unless (mkdir $current, 0755) { exit 2 if -l $current || !-d _; }
  }
}
while (my $line = <STDIN>) {
  chomp $line;
  my ($offset, $packed, $size, $crc, $method, $executable, $name) = split / /, $line;
  $name = decode_base64($name);
  if ($name =~ m{/\z}) { folder(substr($name, 0, -1)); next; }
  folder($1) if $name =~ m{\A(.*)/}s;
  seek($in, $offset, 0) or exit 2;
  exit 3 unless read($in, my $header, 30) == 30;
  my ($sign, undef, $flags, $local, undef, undef, undef, undef, undef, $name_length, $extra) = unpack('VvvvvvVVVvv', $header);
  exit 3 unless $sign == 0x04034b50 && $local == $method && !($flags & 1);
  exit 3 unless read($in, my $local_name, $name_length) == $name_length;
  exit 3 unless $local_name eq $name;
  seek($in, $extra, 1) or exit 3;
  sysopen(my $out, "$root/$name", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, $executable ? 0755 : 0644) or exit 3;
  binmode $out;
  my ($inflate, $status) = $method == 8
    ? Compress::Raw::Zlib::Inflate->new(-WindowBits => -MAX_WBITS(), -LimitOutput => 1, -Bufsize => 65536, -AppendOutput => 0) : (undef, Z_OK);
  exit 3 if $method == 8 && $status != Z_OK;
  my ($left, $written, $sum, $done) = ($packed, 0, crc32(''), $method == 0);
  my $emit = sub {
    my ($data) = @_;
    $written += length $data;
    exit 3 if $written > $size;
    $sum = crc32($data, $sum);
    print {$out} $data or exit 2;
  };
  while ($left > 0) {
    my $want = $left < 65536 ? $left : 65536;
    exit 3 unless read($in, my $chunk, $want) == $want;
    $left -= $want;
    if ($method == 0) { $emit->($chunk); next; }
    while (!$done) {
      my $state = $inflate->inflate($chunk, my $data);
      $emit->($data) if defined $data && length $data;
      if ($state == Z_STREAM_END) { $done = 1; last; }
      last if ($state == Z_OK || $state == Z_BUF_ERROR) && !length $chunk;
      exit 3 unless $state == Z_OK || $state == Z_BUF_ERROR;
    }
    last if $done;
  }
  exit 3 unless $done && $written == $size && $sum == $crc;
  close $out or exit 2;
}
`;
