-- A stale feedback dialog build submitted i18n keys instead of rendered labels.
-- Repair only the exact malformed records, preserving the user's free-form text.
UPDATE tickets
SET subject = CASE subject
  WHEN '[fb.subjectPrefix] fb.kindIdea' THEN '[Geri bildirim] Öneri'
  WHEN '[fb.subjectPrefix] fb.kindIssue' THEN '[Geri bildirim] Sorun bildirimi'
  WHEN '[fb.subjectPrefix] fb.kindPraise' THEN '[Geri bildirim] Geri bildirim'
  ELSE subject
END
WHERE subject IN (
  '[fb.subjectPrefix] fb.kindIdea',
  '[fb.subjectPrefix] fb.kindIssue',
  '[fb.subjectPrefix] fb.kindPraise'
);

UPDATE ticket_messages
SET body = regexp_replace(
  body,
  '^fb\\.kind fb\\.kindIdea(\\n\\n)?',
  E'Tür: Öneri\\n\\n'
)
WHERE body ~ '^fb\\.kind fb\\.kindIdea(\\n\\n)?';

UPDATE ticket_messages
SET body = regexp_replace(
  body,
  '^fb\\.kind fb\\.kindIssue(\\n\\n)?',
  E'Tür: Sorun bildirimi\\n\\n'
)
WHERE body ~ '^fb\\.kind fb\\.kindIssue(\\n\\n)?';

UPDATE ticket_messages
SET body = regexp_replace(
  body,
  '^fb\\.kind fb\\.kindPraise(\\n\\n)?',
  E'Tür: Geri bildirim\\n\\n'
)
WHERE body ~ '^fb\\.kind fb\\.kindPraise(\\n\\n)?';
