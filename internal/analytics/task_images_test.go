package analytics

import (
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestTaskImagesInDescriptionOrder(t *testing.T) {
	id, a, b, c := uuid.New(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	prefix := "msgnr-attachment://task/" + id.String() + "/"
	body := strings.Join([]string{
		"Details ![экран \\[1\\].png](" + prefix + a + ") with text",
		"![](" + prefix + b + ")",
		"![duplicate](" + prefix + strings.ToUpper(a) + ")",
		"![third][photo]",
		"",
		"[photo]: " + prefix + c,
	}, "\n")
	require.Equal(t, []TaskImage{{ID: a, Name: "экран [1].png"}, {ID: b, Name: b}, {ID: c, Name: "third"}}, taskImages(id, body))
}

func TestTaskImagesIgnoreNonImagesAndUnrelatedAttachments(t *testing.T) {
	id, a := uuid.New(), uuid.NewString()
	dest := "(msgnr-attachment://task/" + id.String() + "/" + a + ")"
	for _, body := range []string{
		"", "ordinary [name]" + dest, "msgnr-attachment://task/" + id.String() + "/" + a,
		"\\![escaped]" + dest, "`![example]" + dest + "`",
		"~~~md\n![example]" + dest + "\n~~~", "    ![example]" + dest,
		"![url](https://example.invalid/image.png)", "![inline](data:image/png;base64,YQ==)",
		"![file](file:///etc/hosts)", "![other](msgnr-attachment://task/" + uuid.NewString() + "/" + a + ")",
		"![doc](msgnr-attachment://document/" + id.String() + "/" + a + ")",
		"![draft](msgnr-staged-attachment://task/" + a + ")",
		"![bad]" + strings.ReplaceAll(dest, a, "not-a-uuid"), "![query]" + strings.ReplaceAll(dest, a, a+"?foo=bar"),
	} {
		require.Empty(t, taskImages(id, body), body)
	}
}
