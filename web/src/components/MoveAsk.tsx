import { useState, type ReactNode } from 'react';
import { call } from '../bridge/client';
import { t } from '../i18n';
import { Modal } from './Modal';
import { Button } from './primitives';

interface Named {
  id: string;
  name: string;
}

interface Asked {
  title: string;
  what: string;
  out: boolean;
  go: () => void;
}

/**
 * Moving a part of an Environment onto another network or machine asks
 * first, and says what that does to the Environment. Anything else goes
 * straight on. Render the first item where the modal may show.
 */
export function useMoveAsk(): [ReactNode, (part: Named, to: Named | null, from: Named | null, go: () => void) => void] {
  const [asked, setAsked] = useState<Asked | null>(null);

  const ask = async (part: Named, to: Named | null, from: Named | null, go: () => void) => {
    // Read now: a page's list can be older than an Environment made since.
    const list = await call('environment.list').catch(() => []);
    const env = list.find((each) => each.parts.some((p) => p.id === part.id));
    if (!env) {
      go();
      return;
    }
    // The engine leaves a driver outside the Environment alone, so the
    // Environment would start the part without it.
    const outside = to && !env.parts.some((p) => p.id === to.id);
    setAsked({
      title: to
        ? t('beatbox.environment.move.to', { name: part.name, to: to.name })
        : t('beatbox.environment.move.out', { name: part.name, from: from?.name ?? '' }),
      what: [
        t('beatbox.environment.move.what', { name: part.name, env: env.name }),
        outside ? t('beatbox.environment.move.outside', { to: to.name, env: env.name }) : '',
      ].filter(Boolean).join(' '),
      out: !to,
      go,
    });
  };

  const modal = asked ? (
    <Modal title={asked.title} icon="alert" width={440} onClose={() => setAsked(null)}
           footer={<>
             <span style={{ flex: 1 }} />
             <Button onClick={() => setAsked(null)}>{t('beatbox.net.keep')}</Button>
             <Button variant="primary" onClick={() => { setAsked(null); asked.go(); }}>{t(asked.out ? 'beatbox.environment.move.take' : 'beatbox.environment.move.do')}</Button>
           </>}>
      <p className="bb-closing" style={{ margin: 0 }}>{asked.what}</p>
    </Modal>
  ) : null;

  return [modal, (part, to, from, go) => void ask(part, to, from, go)];
}
