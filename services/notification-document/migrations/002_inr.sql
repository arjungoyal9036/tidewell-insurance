-- Money placeholders are now rendered as formatted rupees (₹), so the separate currency code is dropped.
UPDATE templates SET subject = replace(subject, ' {{currency}}', ''), body = replace(body, ' {{currency}}', '');
