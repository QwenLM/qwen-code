BEGIN {
  in_comment = 0
  quote = ""
  depth = 0
  coarse_depth = 0
  media_header = ""
  unsupported_pointer_query = 0
  pointer_kind = ""
  pointer_depth = 0
}
{
  text = $0
  out = ""
  for (i = 1; i <= length(text); i++) {
    c = substr(text, i, 1)
    next_char = substr(text, i + 1, 1)
    if (in_comment) {
      if (c == "*" && next_char == "/") {
        in_comment = 0
        i++
      }
      continue
    }
    if (quote != "") {
      if (c == "\\") {
        i++
      } else if (c == quote) {
        quote = ""
      }
      continue
    }
    if (c == "/" && next_char == "*") {
      in_comment = 1
      i++
      continue
    }
    if (c == "\"" || c == "\047") {
      quote = c
      continue
    }
    out = out c
  }

  visible = ""
  for (i = 1; i <= length(out); i++) {
    c = substr(out, i, 1)
    if (media_header == "" && substr(out, i, 6) == "@media") {
      media_header = "@media"
    } else if (media_header != "") {
      media_header = media_header c
    }
    if (c == "{" && media_header != "") {
      query = media_header
      media_header = ""
      if (query ~ /pointer[[:space:]]*:[[:space:]]*coarse/) {
        query_pointer_kind = "coarse"
      } else if (query ~ /pointer[[:space:]]*:[[:space:]]*fine/) {
        query_pointer_kind = "fine"
      } else {
        query_pointer_kind = ""
      }
      if ((query_pointer_kind != "" && pointer_kind != "" &&
          pointer_kind != query_pointer_kind) ||
          (query ~ /pointer[[:space:]]*:[[:space:]]*coarse/ &&
           query ~ /pointer[[:space:]]*:[[:space:]]*fine/)) {
        unsupported_pointer_query = 1
      }
      if (pointer_kind == "" && query_pointer_kind == "coarse" &&
          query !~ /(^|[[:space:]])not([[:space:]]|\()/) {
        coarse_depth = depth + 1
      }
      if (pointer_kind == "" && query_pointer_kind != "") {
        pointer_kind = query_pointer_kind
        pointer_depth = depth + 1
      }
    }
    if (!coarse_only || (coarse_depth > 0 && depth >= coarse_depth)) {
      visible = visible c
    }
    if (c == "{") {
      depth++
    } else if (c == "}") {
      depth--
      if (pointer_depth > 0 && depth < pointer_depth) {
        pointer_kind = ""
        pointer_depth = 0
        coarse_depth = 0
      }
    }
  }
  if (visible != "") print visible
}
END {
  if (in_comment || quote != "" || depth != 0 || media_header != "" ||
      unsupported_pointer_query) exit 2
}
