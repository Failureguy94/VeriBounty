import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import SolanaWalletProvider from './components/WalletProvider';
import { wakeBackend } from './lib/blockchain';
import './index.css';

wakeBackend();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <SolanaWalletProvider>
      <App />
    </SolanaWalletProvider>
  </React.StrictMode>
);
