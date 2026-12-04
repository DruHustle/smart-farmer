# Retain only the fixed transport grammar. Never copy arbitrary fixture text.
# Limits are run-wide: carry them into later phases so missing events after an
# earlier cap cannot be mistaken for proof that a request never arrived.
function integer(value, maximum) {
  return value ~ /^(0|[1-9][0-9]*)$/ && length(value) <= 8 && value + 0 <= maximum
}
function category(value) {
  return value ~ /^(connection-reset|connection-refused|connection-timeout|handshake-timeout|tls-protocol|tls-peer-alert|other)$/
}
$0 == "ONESA_DEVICE_TRANSPORT limit connections" { connections_limit = 1; next }
$0 == "ONESA_DEVICE_TRANSPORT limit requests" { requests_limit = 1; next }
$0 == "ONESA_DEVICE_TRANSPORT limit lines" { lines_limit = 1; next }
NR <= from { next }
NF != 8 || $1 != "ONESA_DEVICE_TRANSPORT" { next }
# Reject extra whitespace as well as additional/unknown fields.
$0 != $1 " " $2 " " $3 " " $4 " " $5 " " $6 " " $7 " " $8 { next }
$7 !~ /^[0-9]+$/ || length($7) != 13 || substr($7, 1, 1) == "0" || !integer($8, 86400000) { next }
{
  valid = 0
  if ($2 == "connection" && integer($3, 128) && $4 ~ /^(ipv4|ipv6)$/) {
    if ($3 > 0 && $5 ~ /^(accepted|secure)$/ && $6 == "-") valid = 1
    if ($3 > 0 && $5 == "closed" && $6 ~ /^(normal|error)$/) valid = 1
    if ($5 == "tls-error" && category($6)) valid = 1
  }
  if ($2 == "authorize" && integer($3, 32) && $3 > 0 && integer($4, 128)) {
    if ($5 ~ /^(request|request-aborted|upstream-connect|upstream-end|upstream-aborted)$/ && $6 == "-") valid = 1
    if ($5 == "upstream-socket" && $6 ~ /^(connecting|reused|ready)$/) valid = 1
    if ($5 ~ /^(upstream-headers|downstream-finish)$/ && $6 ~ /^[1-5][0-9][0-9]$/) valid = 1
    if ($5 == "upstream-error" && category($6)) valid = 1
    if ($5 == "upstream-close" && $6 ~ /^(complete|incomplete)$/) valid = 1
    if ($5 == "downstream-close" && $6 ~ /^(finished|unfinished)$/) valid = 1
  }
  if (valid) {
    if (count++ < 509) print
    else lines_limit = 1
  }
}
END {
  if (connections_limit) print "ONESA_DEVICE_TRANSPORT limit connections"
  if (requests_limit) print "ONESA_DEVICE_TRANSPORT limit requests"
  if (lines_limit) print "ONESA_DEVICE_TRANSPORT limit lines"
}
