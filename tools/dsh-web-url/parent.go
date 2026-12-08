package main

// parentWatcher reports whether the process that launched this one is gone.
// Losing the parent means the SSH session ended and the tunnel with it, so the
// launcher exits instead of lingering as an orphan.
type parentWatcher interface {
	Changed() bool
}
