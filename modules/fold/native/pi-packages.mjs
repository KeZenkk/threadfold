import {piCandidates} from './pi-access.mjs';
import {packageReaders} from './pi-reader.mjs';
import {selectPackages} from './pi-selection.mjs';

export async function preparePackages(root,agentId,loadSdk=()=>import('@earendil-works/pi-coding-agent')) {
  const pins=await piCandidates(root,agentId);
  if (!pins.length) return [];
  const sdk=await loadSdk();
  const {readers}=await selectPackages(pins,[],pin=>packageReaders({root,agentId,sdk,...pin}));
  return readers;
}
