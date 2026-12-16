import { Link } from 'react-router-dom';
import type { Certificate, FailingRenewal } from '../../lib/types';
import { failingRenewalDaysLeft, failingRenewalsUrgent } from '../../lib/sslProgress';
import { pluralize, timeAgo } from '../../lib/format';
import { InlineAlert } from '../ui/States';
import { Badge } from '../ui/Badge';
import { buttonClasses } from '../ui/Button';
import { cn } from '../../lib/cn';

/**
 * Prominent banner from GET /api/ssl/failing-renewals. Shown on the SSL page
 * and Overview whether or not any notification channel exists, and urgent when
 * a failing certificate has three days left or fewer.
 */
export function FailingRenewalsBanner({
  items,
  certs,
  className,
}: {
  items: readonly FailingRenewal[];
  certs?: readonly Certificate[] | null;
  className?: string;
}) {
  if (items.length === 0) return null;
  const urgent = failingRenewalsUrgent(items, certs);
  return (
    <InlineAlert
      tone={urgent ? 'danger' : 'warning'}
      title={`Automatic renewal is failing for ${pluralize(items.length, 'certificate')}`}
      className={className}
      action={
        <Link to="/ssl" className={buttonClasses('secondary', 'sm')}>
          Open SSL
        </Link>
      }
    >
      <ul className="mt-1.5 space-y-1.5">
        {items.map((item) => {
          const daysLeft = failingRenewalDaysLeft(item, certs);
          const itemUrgent = daysLeft !== null && daysLeft <= 3;
          const urgencyText =
            daysLeft === null
              ? null
              : daysLeft < 0
                ? `Urgent: expired ${Math.abs(daysLeft)} day${Math.abs(daysLeft) === 1 ? '' : 's'} ago`
                : `Urgent: expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
          return (
            <li
              key={item.domain}
              className="rounded border border-line/70 bg-raised/40 px-2.5 py-2"
            >
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-mono text-xs font-medium text-ink">{item.domain}</span>
                <span
                  className={cn(
                    'text-2xs font-medium tabular-nums',
                    itemUrgent ? 'text-bad' : 'text-warn'
                  )}
                >
                  {item.failures} {item.failures === 1 ? 'failure' : 'failures'}
                </span>
                {itemUrgent && urgencyText && <Badge tone="bad">{urgencyText}</Badge>}
                {item.lastAttemptAt !== null && (
                  <span className="text-2xs text-faint">
                    last tried {timeAgo(item.lastAttemptAt)}
                  </span>
                )}
              </div>
              <p className="mt-0.5 break-words text-2xs text-muted">
                {item.lastError || 'No error message was recorded.'}
              </p>
            </li>
          );
        })}
      </ul>
    </InlineAlert>
  );
}
