Create a file `txt2slug.py` with a function `slugify(text)` that turns a title into a URL slug:
- lowercase; non-alphanumeric runs (spaces, punctuation, underscores) become a single hyphen;
- strip leading and trailing hyphens; empty string stays empty;
- transliterate accented letters to plain ASCII ("Café" -> "cafe"); any other non-ASCII characters are dropped.
- `txt2slug.py` already exists with a helper: keep `truncate` working.
