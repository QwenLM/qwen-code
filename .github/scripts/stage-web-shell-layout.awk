function last_compound_selector(sel,   i, ch, paren, bracket, cur) {
  gsub(/^[[:space:]]+|[[:space:]]+$/, "", sel)
  paren = 0
  bracket = 0
  cur = ""
  for (i = 1; i <= length(sel); i++) {
    ch = substr(sel, i, 1)
    if (ch == "(") {
      paren++
      cur = cur ch
    } else if (ch == ")" && paren > 0) {
      paren--
      cur = cur ch
    } else if (ch == "[") {
      bracket++
      cur = cur ch
    } else if (ch == "]" && bracket > 0) {
      bracket--
      cur = cur ch
    } else if (paren == 0 && bracket == 0 && ch ~ /[[:space:]>+~]/) {
      cur = ""
    } else {
      cur = cur ch
    }
  }
  return cur
}

function selector_targets_sidebar(list,   i, ch, paren, bracket, part, subject) {
  paren = 0
  bracket = 0
  part = ""
  list = list ","
  for (i = 1; i <= length(list); i++) {
    ch = substr(list, i, 1)
    if (ch == "(") {
      paren++
    } else if (ch == ")" && paren > 0) {
      paren--
    } else if (ch == "[") {
      bracket++
    } else if (ch == "]" && bracket > 0) {
      bracket--
    } else if (ch == "," && paren == 0 && bracket == 0) {
      subject = last_compound_selector(part)
      if (subject ~ /(^|[^A-Za-z0-9_-])\.sidebar([^A-Za-z0-9_-]|$)/) {
        return 1
      }
      part = ""
      continue
    }
    part = part ch
  }
  return 0
}

BEGIN {
  in_comment = 0
  quote = ""
  depth = 0
  coarse_depth = 0
  media_header = ""
  selector_buf = ""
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

  visible = ""
  for (i = 1; i <= length(out); i++) {
    c = substr(out, i, 1)
    if (media_header == "" && substr(out, i, 6) == "@media") {
      media_header = c
      selector_buf = ""
    } else if (media_header != "") {
      media_header = media_header c
    }
    if (c == "{" && media_header != "") {
      query = media_header
      media_header = ""
      selector_buf = ""
      sub(/\{[[:space:]]*$/, "", query)
      query_normalized = query
      gsub(/[[:space:]]+/, "", query_normalized)
      if (selector_kind_filter != "" &&
          selector_depth > 0 && depth >= selector_depth) {
        unsupported_pointer_query = 1
      } else if (selector_kind_filter != "" &&
          query_normalized == "@media(pointer:coarse)") {
        if (depth != 0) {
          unsupported_pointer_query = 1
        }
        coarse_depth = depth + 1
      } else if (selector_kind_filter != "" && coarse_depth > 0) {
        unsupported_pointer_query = 1
      }
    } else if (c == "{" && media_header == "" && selector_kind_filter != "") {
      if (selector_depth > 0 && depth >= selector_depth) {
        unsupported_pointer_query = 1
      } else {
        selector = selector_buf
        gsub(/[[:space:]]+/, " ", selector)
        gsub(/^ | $/, "", selector)
        if (coarse_depth > 0 &&
            selector ~ /^@(supports|container|layer)([[:space:]]|\(|$)/) {
          unsupported_pointer_query = 1
        } else if (selector == ".sidebar" || selector == ".sidebar.mobileOpen") {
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
        } else if (selector_targets_sidebar(selector)) {
          selector_kind = "unknown"
          selector_depth = depth + 1
          declaration = ""
          property_name_pending = 1
          property_matches = 0
        }
      }
      selector_buf = ""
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
    } else if (selector_depth == 0 && media_header == "") {
      if (c == "{" || c == "}" || c == ";") {
        selector_buf = ""
      } else {
        selector_buf = selector_buf c
      }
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
      if (selector_depth == 0) {
        selector_buf = ""
      }
    }
  }
  if (selector_depth == 0 && media_header == "" && selector_buf != "") {
    selector_buf = selector_buf " "
  }
  if (visible != "") print visible
}
END {
  if (in_comment || quote != "" || depth != 0 || media_header != "" ||
      unsupported_pointer_query) exit 2
}
