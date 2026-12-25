import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import '@fontsource-variable/hanken-grotesk';
import './styles.css';
import {App} from './App';
import {applySavedTheme} from './theme';

applySavedTheme();
// macOS draws its window buttons over the header, which then needs room for them.
document.documentElement.dataset.platform = /Mac/.test(navigator.platform)
  ? 'mac'
  : 'other';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
