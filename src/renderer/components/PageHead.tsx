import type {ReactNode} from 'react';

/** Status and errors replace the subtitle, so nothing below them moves. */
export function PageHead({
  title,
  text,
  error,
  action,
}: {
  title: string;
  text: string;
  error?: string | null;
  action?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        <p className={error ? 'is-danger' : undefined} role="status">
          {error ?? text}
        </p>
      </div>
      {action}
    </div>
  );
}
