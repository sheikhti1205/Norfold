import './index.css';
import {migrateLegacyHashUrl} from './utils/legacyHashUrl';
import {prepareLocalDataEpoch} from './services/dataEpoch';
import {captureExternalAuthEntryFromWindow} from './utils/externalAuthEntry';
import {colorTokensFor} from './design/colorSystem';

// A `#/...` address minted by the retired hash router becomes its ordinary
// path before anything reads the URL: credential capture, the fixture gate and
// the router itself all see the route the address actually meant.
migrateLegacyHashUrl();
// Strip credential-bearing callback URLs immediately,without starting Auth.
captureExternalAuthEntryFromWindow();

async function boot(){
  try{
    await prepareLocalDataEpoch();
  }catch{
    const root=document.getElementById('root');
    if(!root)return;
    // No persisted appearance owner is allowed to run yet. Reuse the canonical
    // default palette without starting preference owners or minting another one.
    const mode=globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches?'dark':'light';
    for(const [key,value] of Object.entries(colorTokensFor(mode)))document.documentElement.style.setProperty(key,value);
    const section=document.createElement('main');
    section.className='mx-auto max-w-lg bg-surface px-5 py-10 text-on-surface';
    const title=document.createElement('h1');
    title.className='text-xl font-semibold';title.textContent='Unable to open Norfold';
    const message=document.createElement('p');
    message.setAttribute('role','alert');message.className='mt-3 text-on-surface-variant';
    message.textContent='Your saved data has not been cleared. Check available storage, then try again.';
    const retry=document.createElement('button');
    retry.type='button';retry.className='fb-button-primary mt-5 min-h-[48px] rounded-full bg-primary px-5 py-2 text-on-primary';
    retry.textContent='Try again';retry.addEventListener('click',()=>{
      // Keep the captured callback in memory; reload would discard it.
      retry.disabled=true;
      void boot();
    });
    section.append(title,message,retry);root.replaceChildren(section);
    return;
  }
  // L-FIXTURE: the static visual-preflight route is login-free by contract
  // (src/fixture/README.md), so it mounts outside the app shell instead of
  // waiting on a session restore it does not need. It answers its path — the
  // catalogue and the chrome stage — and still answers the hash form a
  // pre-migration bookmark carries. Dev/audit-only: `import.meta.env.DEV` is
  // statically false in a build, so the branch and its dynamic import are
  // dropped and no fixture chunk is emitted into a production bundle.
  const fixturePath=window.location.pathname;
  const fixtureRoute=fixturePath==='/__fixture'||fixturePath.startsWith('/__fixture/')
    ? `${fixturePath}${window.location.search}`
    : window.location.hash.startsWith('#/__fixture')?window.location.hash.slice(1):'';
  if(import.meta.env.DEV&&fixtureRoute){
    const root=document.getElementById('root');
    if(root){
      const {mountFixturePreview}=await import('./fixture/preview');
      // The route carries its own query, including any reviewer flag such as
      // `?chooser=1`, so a MemoryRouter mount can still be deep-linked.
      mountFixturePreview(root, fixtureRoute);
      return;
    }
  }
  // A static App import would start account owners before preparation settles.
  await import('./startApp');
}
void boot();
