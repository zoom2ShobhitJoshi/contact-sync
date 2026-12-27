import {CircleCheck, RotateCcw} from 'lucide-react';
import {contactLabel} from '@shared/jids';
import type {ContactSyncState} from '@shared/types';
import {KindIcon} from './KindIcon';
import {PageHead} from './PageHead';

export function FailedPage({
  states,
  canRetry,
  error,
  onRetry,
}: {
  /** Contacts with at least one failed file. */
  states: ContactSyncState[];
  canRetry: boolean;
  error: string | null;
  onRetry: (contact: {id: string; name: string}) => void;
}) {
  return (
    <>
      <PageHead title="Failed" text="Files that could not be saved, and why." error={error} />
      {states.length === 0 ? (
        <div className="empty">
          <CircleCheck size={28} />
          <p>Nothing failed.</p>
          <span>If a file cannot be saved, it waits here so you can retry it.</span>
        </div>
      ) : (
        <div className="stack">
          {states.map((state) => (
            <section className="column" key={state.contactId} aria-label={contactLabel(state.contactName, state.contactId)}>
              <div className="column-head">
                <h2>{contactLabel(state.contactName, state.contactId)}</h2>
                <span className="count">{state.failures!.length}</span>
                <button
                  className="btn btn-primary push"
                  type="button"
                  disabled={!canRetry}
                  onClick={() => onRetry({id: state.contactId, name: state.contactName})}
                >
                  <RotateCcw size={16} /> Retry all
                </button>
              </div>
              <ul className="failures">
                {state.failures!.map((failure) => (
                  <li key={failure.messageId}>
                    <KindIcon kind={failure.kind} />
                    <strong className="codes">{failure.fileName}</strong>
                    <span className="is-danger">{failure.error}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
