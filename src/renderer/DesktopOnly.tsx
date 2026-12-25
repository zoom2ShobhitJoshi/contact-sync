import {Brand} from './components/Header';

/** Shown only if the UI is opened outside the Electron app. */
export function DesktopOnly() {
  return (
    <div className="connect on-hero">
      <main className="connect-inner">
        <div>
          <Brand />
          <h1>Open the desktop app.</h1>
          <p className="connect-lead">
            Contact Sync runs on macOS and Windows, not in a browser. During
            development, start it with <code>npm run dev</code>.
          </p>
        </div>
      </main>
    </div>
  );
}
