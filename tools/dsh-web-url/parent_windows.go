//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

const (
	synchronize  = 0x00100000
	waitObject0  = 0x00000000
	th32csSnapPr = 0x00000002
)

// windowsParentWatcher opens the parent process once and waits on its handle:
// Windows signals the handle when the process exits, which is exactly "the SSH
// session that spawned us is gone".
type windowsParentWatcher struct {
	handle syscall.Handle
	valid  bool
}

func newParentWatcher() parentWatcher {
	ppid, ok := parentPID()
	if !ok || ppid == 0 {
		// Unknown parent (detached start): disable the check rather than exiting
		// immediately, so a launcher started by a service still works.
		return &windowsParentWatcher{}
	}
	handle, err := syscall.OpenProcess(synchronize, false, ppid)
	if err != nil {
		return &windowsParentWatcher{}
	}
	return &windowsParentWatcher{handle: handle, valid: true}
}

func (p *windowsParentWatcher) Changed() bool {
	if !p.valid {
		return false
	}
	event, err := syscall.WaitForSingleObject(p.handle, 0)
	if err != nil {
		return false
	}
	return event == waitObject0
}

// parentPID reads the parent process id from a process snapshot (no cgo).
func parentPID() (uint32, bool) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(th32csSnapPr, 0)
	if err != nil {
		return 0, false
	}
	defer syscall.CloseHandle(snapshot)

	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	self := uint32(syscall.Getpid())
	for err = syscall.Process32First(snapshot, &entry); err == nil; err = syscall.Process32Next(snapshot, &entry) {
		if entry.ProcessID == self {
			return entry.ParentProcessID, true
		}
	}
	return 0, false
}
