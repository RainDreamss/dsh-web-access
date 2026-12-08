//go:build !windows

package main

import "syscall"

// unixParentWatcher polls getppid(): when the session shell dies the launcher is
// reparented to init (pid 1) and the value changes.
type unixParentWatcher struct {
	initial int
}

func newParentWatcher() parentWatcher {
	return &unixParentWatcher{initial: syscall.Getppid()}
}

func (p *unixParentWatcher) Changed() bool {
	return syscall.Getppid() != p.initial
}
