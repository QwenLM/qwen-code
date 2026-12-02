BEGIN {
  in_comment = 0
  quote = ""
  depth = 0
  coarse_depth = 0
  media_header = ""
  selector_kind = ""
  selector_depth = 0
  declaration = ""
  property_name_pending = 0
  property_matches = 0
  unsupported_pointer_query = 0
  if (coarse_only) selector_kind_filter = "coarse"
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

  if (selector_kind_filter != "" && coarse_depth > 0 &&
      out ~ /(^|[[:space:]])@(supports|container|layer)([[:space:]]|\()/) {
    unsupported_pointer_query = 1
  }
  visible = ""
  for (i = 1; i <= length(out); i++) {
    c = substr(out, i, 1)
    if (media_header == "" && substr(out, i, 6) == "@media") {
      media_header = c
    } else if (media_header != "") {
      media_header = media_header c
    }
    if (c == "{" && media_header != "") {
      query = media_header
      media_header = ""
      sub(/\{[[:space:]]*$/, "", query)
      query_normalized = query
      gsub(/[[:space:]]+/, "", query_normalized)
      if (selector_kind_filter != "" &&
          query_normalized == "@media(pointer:coarse)") {
        if (depth != 0) {
          unsupported_pointer_query = 1
        }
        coarse_depth = depth + 1
      } else if (selector_kind_filter != "" && coarse_depth > 0) {
        unsupported_pointer_query = 1
      }
    }
    if (c == "{" && media_header == "" && selector_kind_filter != "") {
      selector = substr(out, 1, i - 1)
      sub(/^.*\{[[:space:]]*/, "", selector)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", selector)
      if (selector == ".sidebar" || selector == ".sidebar.mobileOpen") {
        if (depth == 0) {
          selector_kind = "root"
        } else if (coarse_depth > 0 && depth == coarse_depth) {
          selector_kind = "coarse"
        } else {
          selector_kind = "unknown"
        }
        selector_depth = depth + 1
        declaration = ""
        property_name_pending = 1
        property_matches = 0
      }
      if (selector_depth > 0 && depth >= selector_depth) {
        unsupported_pointer_query = 1
      }
    }
    if (selector_depth > 0 && depth == selector_depth) {
      if (c == "{" || c == ";") {
        declaration = ""
        property_name_pending = 1
        property_matches = 0
      } else if (c == ":" && property_name_pending) {
        declaration_name = declaration
        gsub(/[[:space:]]+/, "", declaration_name)
        property_matches = declaration_name == "width" ||
            declaration_name == "min-width"
        property_name_pending = 0
      } else if (property_name_pending) {
        declaration = declaration c
      }
      if (property_matches && c != "{") {
        if (selector_kind == "unknown") {
          unsupported_pointer_query = 1
        } else if (selector_kind == selector_kind_filter) {
          visible = visible c
        }
      }
    } else if (selector_kind_filter == "") {
      visible = visible c
    }
    if (c == "{") {
      depth++
    } else if (c == "}") {
      depth--
      if (selector_depth > 0 && depth < selector_depth) {
        selector_kind = ""
        selector_depth = 0
        declaration = ""
        property_name_pending = 0
        property_matches = 0
      }
      if (coarse_depth > 0 && depth < coarse_depth) {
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
