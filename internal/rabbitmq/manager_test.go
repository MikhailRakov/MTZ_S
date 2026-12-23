package rabbitmq

import "testing"

func TestNormalizeURL(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{name: "plain", in: "amqp://guest:guest@rabbit:5672/", want: "amqp://guest:guest@rabbit:5672/"},
		{name: "double quotes from env", in: `"amqp://guest:guest@rabbit:5672/"`, want: "amqp://guest:guest@rabbit:5672/"},
		{name: "single quotes and CRLF", in: "'amqp://guest:guest@rabbit:5672/'\r\n", want: "amqp://guest:guest@rabbit:5672/"},
		{name: "spaces", in: "  amqp://guest:guest@rabbit:5672/  ", want: "amqp://guest:guest@rabbit:5672/"},
		{name: "unmatched quote is kept", in: "\"amqp://guest:guest@rabbit:5672/", want: "\"amqp://guest:guest@rabbit:5672/"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := normalizeURL(tt.in); got != tt.want {
				t.Fatalf("normalizeURL(%q) = %q, want %q", tt.in, got, tt.want)
			}
		})
	}
}
