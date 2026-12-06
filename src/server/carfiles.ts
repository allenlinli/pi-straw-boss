import type { CarFile } from '../train/cars.ts';

export const changedAt = (held: {file:CarFile}) => held.file.states.at(-1)?.at ?? '';
/** Keep the newest cars in book order, including after journal recovery (whose initial order is by filename). */
export function newestFiles<T extends {file:CarFile}>(list:T[]):T[] {
 const limit=256;
 if(list.length<=limit) return list;
 const keep=new Set([...list].sort((a,b)=>changedAt(a)<changedAt(b)?1:changedAt(a)>changedAt(b)?-1:0).slice(0,limit));
 return list.filter(h=>keep.has(h));
}
