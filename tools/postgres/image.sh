#!/usr/bin/env bash
set -eu
case $(uname -m) in
  x86_64) digest=70ef1f19865cfe172f19bc340a8937d119f29a00822803ae3f1880a6e5ae4de7 ;;
  aarch64) digest=1f465d74b21124b939ef162897c89b92d97d287e3e82480618edd5a9ae5126a6 ;;
esac
image="quay.io/pypa/manylinux_2_28_$(uname -m)@sha256:$digest"
echo "$image"
