# Sourced by the checks: how they reach a test server. A private Unix socket, or loopback TCP
# on Windows, where Node cannot open Unix sockets. Both need the random SCRAM password.
# shellcheck shell=bash disable=SC2034
# A directory name in Chinese characters, outside the system code page of the Windows runners.
cjk=$'\xe8\xaf\xbe\xe7\xa8\x8b'
case $(uname -s) in
  MINGW* | MSYS*)
    windows=1
    auth=(--auth-local=reject --auth-host=scram-sha-256)
    server_host() { echo 127.0.0.1; }
    server_options() { echo '-h 127.0.0.1 -p 5467'; }
    ;;
  *)
    windows=
    auth=(--auth-local=scram-sha-256 --auth-host=reject)
    server_host() { echo "$1/socket"; }
    server_options() { echo "-h '' -k $1/socket -p 5467 -c unix_socket_permissions=0700"; }
    ;;
esac

# Usage: server_url <lab> <database>
server_url() {
  local host
  host=$(server_host "$1")
  echo "postgresql://pgtest:$(cat "$1/password")@localhost:5467/$2?host=${host//\//%2F}&sslmode=disable"
}
