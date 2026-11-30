import {readFileSync} from 'node:fs';
export const meetingSystemPrompt=readFileSync(new URL('../feishu-client/system-prompt.md',import.meta.url),'utf8');
export function selectReasoning(question,mode='low'){
  if(['low','medium','high'].includes(mode))return {effort:mode,reason:'configured'};
  if(mode!=='auto')throw Error('Invalid meeting reasoning mode');
  // Production auto mode supplies a semantic selection using retrieved context.
  // Missing that selection must not fall back to a keyword guess or silent low.
  return {effort:'high',reason:'semantic_route_required'};
}
