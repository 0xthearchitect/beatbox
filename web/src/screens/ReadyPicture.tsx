import type { ReadyId } from '../ready';

/** One picture per ready Environment, in the app's greys; mint lights mean running. */
export function ReadyPicture({ id }: { id: ReadyId }) {
  return (
    <svg className="bb-ready-pic" viewBox="0 0 240 120" aria-hidden="true">
      {id === 'business' ? <Business /> : <Site />}
    </svg>
  );
}

/** A small office: the building, its server beside it, a PC on a desk each side. */
function Business() {
  return (
    <>
      <path d="M8 104h224" stroke="#2A2A31" strokeWidth="2" strokeLinecap="round"/>
      <g transform="translate(-8 0)">
      <rect x="84" y="22" width="72" height="82" rx="3" fill="#24242B"/>
      <rect x="84" y="22" width="72" height="9" rx="3" fill="#33333C"/>
      <g fill="#C9C9D2">
      <rect x="93" y="38" width="12" height="9" rx="1.5"/><rect x="114" y="38" width="12" height="9" rx="1.5" fill="#55555F"/><rect x="135" y="38" width="12" height="9" rx="1.5"/>
      <rect x="93" y="54" width="12" height="9" rx="1.5" fill="#55555F"/><rect x="114" y="54" width="12" height="9" rx="1.5"/><rect x="135" y="54" width="12" height="9" rx="1.5"/>
      <rect x="93" y="70" width="12" height="9" rx="1.5"/><rect x="135" y="70" width="12" height="9" rx="1.5" fill="#55555F"/>
      </g>
      <rect x="112" y="84" width="16" height="20" rx="1.5" fill="#0E0E11"/>
      <rect x="160" y="62" width="26" height="42" rx="3" fill="#2E2E36"/>
      <rect x="164" y="67" width="18" height="7" rx="1.5" fill="#1B1B20"/><rect x="164" y="78" width="18" height="7" rx="1.5" fill="#1B1B20"/><rect x="164" y="89" width="18" height="7" rx="1.5" fill="#1B1B20"/>
      <g className="bb-ready-lit"><circle cx="178" cy="70.5" r="1.4"/><circle cx="178" cy="81.5" r="1.4"/><circle cx="178" cy="92.5" r="1.4"/></g>
      </g>
      <g transform="translate(24 56)"><g>
      <rect x="0" y="0" width="34" height="23" rx="2.5" fill="#3A3A44"/>
      <rect x="2.5" y="2.5" width="29" height="16" rx="1" fill="#1B1B20"/>
      <rect x="5.5" y="6" width="14" height="2.4" rx="1.2" fill="#9C9CA6"/>
      <rect x="5.5" y="10.5" width="20" height="2.4" rx="1.2" fill="#55555F"/>
      <rect x="5.5" y="14" width="10" height="2.4" rx="1.2" fill="#55555F"/>
      <path d="M15 23h4l1.5 6h-7z" fill="#3A3A44"/>
      <rect x="10" y="29" width="14" height="2.5" rx="1.2" fill="#3A3A44"/>
      <rect x="-8" y="31.5" width="50" height="3.5" rx="1.5" fill="#4A4A55"/>
      <rect x="-5" y="35" width="3" height="13" fill="#33333C"/><rect x="36" y="35" width="3" height="13" fill="#33333C"/>
      </g>
      </g>
      <g transform="translate(190 56)"><g>
      <rect x="0" y="0" width="34" height="23" rx="2.5" fill="#3A3A44"/>
      <rect x="2.5" y="2.5" width="29" height="16" rx="1" fill="#1B1B20"/>
      <rect x="5.5" y="6" width="14" height="2.4" rx="1.2" fill="#9C9CA6"/>
      <rect x="5.5" y="10.5" width="20" height="2.4" rx="1.2" fill="#55555F"/>
      <rect x="5.5" y="14" width="10" height="2.4" rx="1.2" fill="#55555F"/>
      <path d="M15 23h4l1.5 6h-7z" fill="#3A3A44"/>
      <rect x="10" y="29" width="14" height="2.5" rx="1.2" fill="#3A3A44"/>
      <rect x="-8" y="31.5" width="50" height="3.5" rx="1.5" fill="#4A4A55"/>
      <rect x="-5" y="35" width="3" height="13" fill="#33333C"/><rect x="36" y="35" width="3" height="13" fill="#33333C"/>
      </g>
      </g>
    </>
  );
}

/** A browser window opened at the site's own name. */
function Site() {
  return (
    <>
      <rect x="40" y="14" width="160" height="92" rx="6" fill="#24242B"/>
      <path d="M40 20a6 6 0 0 1 6-6h148a6 6 0 0 1 6 6v10H40z" fill="#33333C"/>
      <g fill="#55555F"><circle cx="50" cy="22" r="2"/><circle cx="57" cy="22" r="2"/><circle cx="64" cy="22" r="2"/></g>
      <rect x="76" y="17" width="112" height="10" rx="5" fill="#1B1B20"/>
      <path d="M83 21.4v-1a2 2 0 0 1 4 0v1" stroke="#9C9CA6" strokeWidth="1" fill="none"/><rect x="82.2" y="21.2" width="5.6" height="4" rx="1" fill="#9C9CA6"/>
      <text x="92" y="25" fontFamily="IBM Plex Mono, monospace" fontSize="7.5" fill="#F2F2F5">shop.local</text>
      <rect x="50" y="38" width="140" height="10" rx="2" fill="#33333C"/>
      <rect x="50" y="54" width="62" height="42" rx="3" fill="#3A3A44"/>
      <path d="M56 90l14-16 10 10 6-6 12 12z" fill="#55555F"/><circle cx="98" cy="64" r="4" fill="#55555F"/>
      <g fill="#3A3A44"><rect x="120" y="56" width="70" height="5" rx="2.5"/><rect x="120" y="66" width="58" height="5" rx="2.5"/><rect x="120" y="76" width="64" height="5" rx="2.5"/></g>
      <rect x="120" y="87" width="30" height="9" rx="4.5" fill="#C9C9D2"/>
    </>
  );
}
