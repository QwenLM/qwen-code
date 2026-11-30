#!/usr/bin/env bash
# Verifies the tree `Stage MySQL binaries for the failover E2E` builds from
# the pinned mysql image. A staging step that copies the wrong path, or a
# staged client whose interpreter the host cannot run, would otherwise fail
# inside the first E2E arm instead of here. The replica set is completed by
# the database container the arms connect to; the stage is only what a host
# without a server install lacks.
set -euo pipefail
root="$1"
share="${root}/usr/share/mysql-8.4"
export LD_LIBRARY_PATH="${root}/usr/lib:${root}/usr/lib64${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}"

for binary in mysql mysqladmin; do
  help="$("${root}/usr/bin/${binary}" --no-defaults --help 2>&1)" || {
    echo "::error::staged ${binary} does not run on this host: ${help}"
    exit 1
  }
  # mysqld resolves share/ relative to the client's install prefix even with
  # --lc-messages-dir, so the staged prefix must carry the share tree.
  case "${help}" in
    *"${share}"*) : ;;
    *)
      echo "::error::staged ${binary} resolves its share tree outside ${share}; a host-installed client shadows the stage"
      exit 1
      ;;
  esac
done
for file in english/errmsg.sys character_sets_dir; do
  if [ ! -e "${share}/${file}" ] && [ ! -d "${share}/${file}" ]; then
    echo "::error::staged share tree is missing ${file}"
    exit 1
  fi
done
