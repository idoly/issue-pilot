#!/usr/bin/env bash
# Called only by ssh-transport.acceptance.ts. The client and this daemon share loopback, not a home directory.
set -euo pipefail
[[ $EUID != 0 && $# == 4 && $1 == -D && $2 == -e && $3 == -f && $4 == /tmp/issue-pilot-ssh-transport-*/sshd_config ]]
root=$(realpath "$(dirname "$4")")
[[ $root =~ ^/tmp/issue-pilot-ssh-transport-[a-zA-Z0-9]+$ && -O $root && $4 == "$root/sshd_config" ]]
exec bwrap --unshare-all --share-net --die-with-parent --new-session --clearenv \
  --setenv PATH /usr/bin:/usr/sbin:/bin --ro-bind /usr /usr \
  --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind /etc/nsswitch.conf /etc/nsswitch.conf \
  --dev /dev --proc /proc --dir /run/sshd --dir "/home/$(id -un)" --tmpfs /tmp \
  --bind "$root" "$root" --chdir / -- /usr/sbin/sshd "$@"
