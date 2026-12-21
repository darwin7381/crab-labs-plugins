"""The review uses pipes, files and in-memory adapters only. Deny creation
of IPv4/IPv6 sockets in test processes and all their descendants on Linux."""
import ctypes as c
import os, sys, errno
lib = c.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(lib.seccomp_init(0x7fff0000))
if not ctx:
    raise RuntimeError("cannot isolate test")
class Compare(c.Structure):
    _fields_=[("arg",c.c_uint),("op",c.c_uint),("a",c.c_uint64),("b",c.c_uint64)]
for domain in [2,10]:
    assert lib.seccomp_rule_add_array(ctx,0x50000 | errno.EPERM,
            lib.seccomp_syscall_resolve_name(b"socket"),1,c.byref(Compare(0,4,domain,0))) == 0
assert lib.seccomp_load(ctx) == 0
import socket
for domain in [socket.AF_INET,socket.AF_INET6]:
    try:
        socket.socket(domain)
    except PermissionError:
        continue
    raise RuntimeError("network was not isolated")
os.execvp(sys.argv[1],sys.argv[1:])
