import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ApiError, errorText, mutation } from './api';
import type { DisplayIssue } from './api';
import { Markdown, useCodeText } from './CardKit';
import { useText } from './Preferences';

export function RequirementEditButton({ online, onEdit }: { online: boolean; onEdit(): void }) {
  const t = useText();
  return (
    <button
      type="button"
      className="btn ghost sm"
      disabled={!online}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onEdit();
      }}
    >
      {t('Edit')}
    </button>
  );
}

export function RequirementContent({
  issue,
  editing,
  online,
  onEditingChange,
  onSaved
}: {
  issue: DisplayIssue;
  editing: boolean;
  online: boolean;
  onEditingChange(next: boolean): void;
  onSaved(): void;
}) {
  const t = useText();
  const codeText = useCodeText();
  const [base, setBase] = useState(issue.description);
  const [draft, setDraft] = useState(issue.description);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const sessionRef = useRef<{ editing: boolean; issueId: string }>({ editing: false, issueId: issue.id });

  useEffect(() => {
    const prev = sessionRef.current;
    if (editing && (!prev.editing || prev.issueId !== issue.id)) {
      setBase(issue.description);
      setDraft(issue.description);
      setSaving(false);
      setError(null);
      setIdempotencyKey(crypto.randomUUID());
    }
    sessionRef.current = { editing, issueId: issue.id };
  }, [editing, issue.id, issue.description]);

  if (!editing) {
    return issue.description ? <Markdown source={issue.description} /> : <p className="muted">{t('No description yet.')}</p>;
  }

  const canSave = !saving && online && draft !== base;

  const save = async () => {
    if (!canSave) return;
    if (issue.description !== base) {
      setError(t('The content changed while you were editing. Copy your text, cancel, and open the editor again.'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await mutation('issue_update', {
        workspaceId: issue.workspaceId,
        issueId: issue.id,
        expectedVersion: issue.version,
        idempotencyKey,
        description: draft
      });
      onEditingChange(false);
      onSaved();
    } catch (failure) {
      setError(failure instanceof ApiError ? codeText(failure.code) : errorText(failure));
    } finally {
      setSaving(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!saving && draft === base) {
        onEditingChange(false);
      }
    }
  };

  return (
    <div className="req-edit reason-box" onKeyDown={handleKeyDown}>
      <p className="notice">
        {t(
          'Scope changes invalidate current delivery evidence. A top-level requirement also receives a new draft design. Active execution must be reconciled first.'
        )}
      </p>
      <div className="field">
        <textarea
          aria-label={t('Requirement content')}
          rows={8}
          maxLength={65536}
          autoFocus
          disabled={saving}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setIdempotencyKey(crypto.randomUUID());
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && canSave) {
              event.preventDefault();
              void save();
            }
          }}
        />
      </div>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="bar-row">
        <button type="button" className="btn" disabled={saving} onClick={() => onEditingChange(false)}>
          {t('Cancel')}
        </button>
        <button type="button" className="btn primary" disabled={!canSave} onClick={() => void save()}>
          {t('Save')}
        </button>
      </div>
    </div>
  );
}
