import { formatDatasetDate } from "../lib/datasetFormat";
import {
  ACCESS_EXPIRES_SOON_DAYS,
  getAccessExpiryStatus,
  type AccessExpiryStatus,
} from "../lib/datasetAccessExpiry";

type AccessExpiryBadgeProps = {
  expiresAt: string;
  /** Reference time in ms, passed in so rendering stays pure. */
  now: number;
};

const statusStyles: Record<
  AccessExpiryStatus,
  { color: string; icon: string; label: string }
> = {
  active: {
    color: "secondary",
    icon: "bi-hourglass-split",
    label: "Access expires",
  },
  soon: {
    color: "warning",
    icon: "bi-exclamation-triangle-fill",
    label: "Access expires soon:",
  },
  expired: {
    color: "danger",
    icon: "bi-x-octagon-fill",
    label: "Access expired",
  },
};

export default function AccessExpiryBadge({
  expiresAt,
  now,
}: AccessExpiryBadgeProps) {
  const status = getAccessExpiryStatus(expiresAt, now);
  const { color, icon, label } = statusStyles[status];

  return (
    <span
      className={`d-inline-flex px-2 py-1 text-${color}-emphasis
        bg-${color}-subtle border border-${color}-subtle rounded-1`}
      data-access-expiry={status}
      title={
        status === "soon"
          ? `Your access ends within ${ACCESS_EXPIRES_SOON_DAYS} days`
          : undefined
      }
    >
      <i className={`bi ${icon} fs-6 pe-1`} aria-hidden="true"></i>
      {label} {formatDatasetDate(expiresAt)}
    </span>
  );
}
