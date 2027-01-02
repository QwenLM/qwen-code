#!/usr/bin/env bash
set -euo pipefail

cd "$1"
shopt -s nullglob
rpms=(./*.rpm)
if [ "${#rpms[@]}" -ne 1 ] || [ ! -f "${rpms[0]}" ]; then
  echo "::error::Expected exactly one desktop RPM in $1."
  exit 1
fi
if [ "$3" = true ] && [ ! -f RPM-GPG-KEY-Qwen-Code ]; then
  echo '::error::Signed RPM verification requires the release public key.'
  exit 1
fi

if [ "$2" = rhel10 ]; then
  epel_url='https://dl.fedoraproject.org/pub/epel/10/Everything/x86_64/Packages/e/epel-release-10-9.el10_3.noarch.rpm'
  epel_sha256='f567aa5c3cde55f579ba5c41c79df97da692a391efddd14b123a4eec0824fbc0'
  dnf install -y --setopt=install_weak_deps=False ca-certificates curl
  curl -fsSL --connect-timeout 15 --max-time 120 -o /tmp/epel-release.rpm "$epel_url"
  echo "$epel_sha256  /tmp/epel-release.rpm" | sha256sum -c -
  dnf install -y /tmp/epel-release.rpm
  dnf install -y --setopt=install_weak_deps=False dnf-plugins-core
  dnf config-manager --set-enabled crb
elif [ "$2" != fedora44 ]; then
  echo "::error::Unknown desktop RPM build root $2."
  exit 1
fi

if [ -f RPM-GPG-KEY-Qwen-Code ]; then
  keydb="$(mktemp -d)"
  rpmkeys --dbpath "$keydb" --import RPM-GPG-KEY-Qwen-Code
  rpmkeys --dbpath "$keydb" --define "_pkgverify_level all" --checksig ./*.rpm
  rpmkeys --import RPM-GPG-KEY-Qwen-Code
  dnf install -y --setopt=install_weak_deps=False --setopt=localpkg_gpgcheck=1 ./*.rpm
else
  dnf install -y --setopt=install_weak_deps=False ./*.rpm
fi
rpm -q qwen-code-desktop
test -x /usr/bin/qwen-code-desktop
ldd_output="$(ldd /usr/bin/qwen-code-desktop 2>&1)" || { echo "::error::$ldd_output"; exit 1; }
if grep -q 'not found' <<< "$ldd_output"; then
  echo '::error::qwen-code-desktop links a shared library missing from its RPM dependencies'
  exit 1
fi
