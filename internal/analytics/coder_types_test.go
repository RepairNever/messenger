package analytics

import "testing"

func TestCoderReviewBranchNames(t *testing.T) {
	for _, value := range []string{"feature/dev-123-alert", "fix-123", "team/исправление", "fix/v1.2.0"} {
		if !coderBranch(value) {
			t.Errorf("valid review branch %q", value)
		}
	}
	for _, value := range []string{"master", "HEAD", "", "@", "feature/-x.lock", ".git", "-flag", "x..y", "foo/", "x//y", "x@{y", "a b", "x\\y", "\tbad", "feature/.x", "foo."} {
		if coderBranch(value) {
			t.Errorf("invalid review branch %q", value)
		}
	}
}
