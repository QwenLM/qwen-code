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

function record_declaration(   name, val, is_current, is_legacy) {
  if (declaration == "" || property_name_pending) return
  name = tolower(declaration_name)
  if (name == "inline-size" || name == "min-inline-size") {
    unsupported = 1
    return
  }
  if (name != "width" && name != "min-width") return
  if (selector_kind == "unknown") {
    unsupported = 1
    return
  }
  val = tolower(declaration_value)
  gsub(/[[:space:]]+/, "", val)
  if (val ~ /!important/) {
    unsupported = 1
    return
  }
  is_current = (val ~ /calc\(var\(--web-shell-sidebar-container-width,100vw\)\*0\.85\)/)
  is_legacy = (val ~ /calc\(var\(--web-shell-sidebar-container-width,100vw\)\*0\.70?\)/)
  if (is_current && is_legacy) {
    unsupported = 1
    return
  }
  if (selector_kind == "coarse") {
    if (is_current) {
      saw_coarse = 1
    } else {
      unsupported = 1
    }
  } else if (selector_kind == "root") {
    if (saw_coarse) {
      unsupported = 1
      return
    }
    if (is_current) {
      saw_root_current = 1
    } else if (is_legacy) {
      saw_root_legacy = 1
    } else if (selector_exact == ".sidebar.mobileOpen" ||
        saw_root_current || saw_root_legacy) {
      saw_root_other = 1
    }
  }
}

BEGIN {
  in_comment = 0
  quote = ""
  depth = 0
  coarse_depth = 0
  media_header = ""
  selector_buf = ""
  selector_kind = ""
  selector_exact = ""
  selector_depth = 0
  declaration = ""
  declaration_name = ""
  declaration_value = ""
  property_name_pending = 0
  saw_coarse = 0
  saw_root_current = 0
  saw_root_legacy = 0
  saw_root_other = 0
  unsupported = 0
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

  for (i = 1; i <= length(out); i++) {
    c = substr(out, i, 1)
    if (media_header == "" && selector_depth == 0 &&
        selector_buf ~ /^[[:space:]]*$/ &&
        substr(tolower(out), i, 6) == "@media" &&
        substr(out, i + 6, 1) ~ /^([[:space:]]|\(|$)/) {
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
      query_normalized = tolower(query)
      gsub(/[[:space:]]+/, "", query_normalized)
      if (query_normalized == "@media(pointer:coarse)" ||
          query_normalized == "@media(hover:none)and(pointer:coarse)" ||
          query_normalized == "@media(pointer:coarse)and(hover:none)") {
        if (depth != 0) {
          unsupported = 1
        }
        coarse_depth = depth + 1
      } else if (coarse_depth > 0) {
        unsupported = 1
      }
    } else if (c == "{" && media_header == "") {
      if (selector_depth > 0 && depth >= selector_depth) {
        unsupported = 1
      } else {
        selector = selector_buf
        gsub(/[[:space:]]+/, " ", selector)
        gsub(/^ | $/, "", selector)
        if (coarse_depth > 0 &&
            tolower(selector) ~ /^@(supports|container|layer)([[:space:]]|\(|$)/) {
          unsupported = 1
        } else if (selector == ".sidebar" || selector == ".sidebar.mobileOpen") {
          if (depth == 0) {
            selector_kind = "root"
          } else if (coarse_depth > 0 && depth == coarse_depth) {
            selector_kind = "coarse"
          } else {
            selector_kind = "unknown"
          }
          selector_exact = selector
          selector_depth = depth + 1
          declaration = ""
          declaration_name = ""
          declaration_value = ""
          property_name_pending = 1
        } else if (selector_targets_sidebar(selector)) {
          selector_kind = "unknown"
          selector_exact = ""
          selector_depth = depth + 1
          declaration = ""
          declaration_name = ""
          declaration_value = ""
          property_name_pending = 1
        }
      }
      selector_buf = ""
    }
    if (selector_depth > 0 && depth == selector_depth) {
      if (c == ";" || c == "}") {
        record_declaration()
        declaration = ""
        declaration_name = ""
        declaration_value = ""
        property_name_pending = 1
      } else if (c == ":" && property_name_pending) {
        declaration_name = declaration
        gsub(/[[:space:]]+/, "", declaration_name)
        declaration_value = ""
        property_name_pending = 0
      } else if (property_name_pending) {
        declaration = declaration c
      } else {
        declaration_value = declaration_value c
      }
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
        selector_exact = ""
        selector_depth = 0
        declaration = ""
        declaration_name = ""
        declaration_value = ""
        property_name_pending = 0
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
}
END {
  if (in_comment || quote != "" || depth != 0 || media_header != "" ||
      unsupported) {
    print "unknown"
    exit 0
  }
  if (saw_coarse && !saw_root_other) {
    print "current"
  } else if (saw_root_current && !saw_root_legacy && !saw_root_other) {
    print "current"
  } else if (saw_root_legacy && !saw_root_current && !saw_root_other) {
    print "legacy"
  } else {
    print "unknown"
  }
}
