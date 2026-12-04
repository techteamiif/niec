import { formatDistanceToNow, parseISO, subSeconds } from "date-fns";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { TooltipProps } from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export type OverviewGranularity = "hourly" | "daily" | "weekly" | "monthly";

export type OverviewSeriesBucket = {
  bucketIndex: number;
  start: string;
  end: string;
  previousStart: string | null;
  previousEnd: string | null;
  currentValue: number;
  previousValue: number | null;
};

export type MembershipTierDataPoint = {
  label: string;
  count: number;
};

export type OverviewActivityItem = {
  id: string;
  actor: string;
  action: string;
  target: string;
  createdAt: string;
};

type ChartPoint = OverviewSeriesBucket & {
  label: string;
  previousLabel: string | null;
};

type ChartMetric = "revenue" | "signups";

type OverviewTooltipProps = TooltipProps<number, string> & {
  metric: ChartMetric;
  formatRevenue: (amountKobo: number) => string;
};

function formatBucketLabel(start: string, end: string, granularity: OverviewGranularity) {
  const bucketStart = parseISO(start);
  if (granularity === "hourly") {
    return new Intl.DateTimeFormat("en-NG", {
      timeZone: "Africa/Lagos",
      month: "short",
      day: "numeric",
      hour: "numeric",
    }).format(bucketStart);
  }
  if (granularity === "daily") {
    return new Intl.DateTimeFormat("en-NG", {
      timeZone: "Africa/Lagos",
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(bucketStart);
  }
  if (granularity === "monthly") {
    return new Intl.DateTimeFormat("en-NG", {
      timeZone: "Africa/Lagos",
      month: "short",
      year: "numeric",
    }).format(bucketStart);
  }
  const dateFormatter = new Intl.DateTimeFormat("en-NG", {
    timeZone: "Africa/Lagos",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return `${dateFormatter.format(bucketStart)} – ${dateFormatter.format(subSeconds(parseISO(end), 1))}`;
}

function createChartPoints(
  buckets: OverviewSeriesBucket[],
  granularity: OverviewGranularity,
): ChartPoint[] {
  return buckets.map((bucket) => ({
    ...bucket,
    label: formatBucketLabel(bucket.start, bucket.end, granularity),
    previousLabel:
      bucket.previousStart && bucket.previousEnd
        ? formatBucketLabel(bucket.previousStart, bucket.previousEnd, granularity)
        : null,
  }));
}

function formatSignupAxis(value: number) {
  return new Intl.NumberFormat("en-NG", { notation: "compact" }).format(value);
}

function formatRevenueAxis(amountKobo: number) {
  const naira = amountKobo / 100;
  if (naira >= 1_000_000) return `₦${(naira / 1_000_000).toFixed(1)}m`;
  if (naira >= 1_000) return `₦${(naira / 1_000).toFixed(0)}k`;
  return `₦${naira.toFixed(0)}`;
}

function OverviewTooltip({ active, payload, metric, formatRevenue }: OverviewTooltipProps) {
  if (!active || !payload?.length) return null;

  const point = payload[0]?.payload as ChartPoint | undefined;
  if (!point) return null;

  const formatValue =
    metric === "revenue" ? formatRevenue : (value: number) => value.toLocaleString();

  return (
    <div className="min-w-52 rounded-md border bg-background p-3 text-sm shadow-md">
      <p className="mb-2 font-medium">{point.label}</p>
      <div className="flex items-center justify-between gap-5">
        <span className="text-muted-foreground">Selected period</span>
        <span className="font-medium">{formatValue(point.currentValue)}</span>
      </div>
      {point.previousValue !== null && point.previousLabel && (
        <div className="mt-1 flex items-center justify-between gap-5">
          <span className="text-muted-foreground">Previous ({point.previousLabel})</span>
          <span className="font-medium">{formatValue(point.previousValue)}</span>
        </div>
      )}
    </div>
  );
}

function ChartSkeleton() {
  return (
    <Card>
      <CardHeader>
        <Skeleton className="h-5 w-36" />
      </CardHeader>
      <CardContent>
        <Skeleton className="h-[260px] w-full" />
      </CardContent>
    </Card>
  );
}

function ChartError({ title, message }: { title: string; message: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex h-[260px] items-center justify-center">
        <p className="text-sm text-destructive">{message}</p>
      </CardContent>
    </Card>
  );
}

function MembershipTierSkeleton() {
  return (
    <Card className="lg:col-span-1">
      <CardHeader>
        <Skeleton className="h-5 w-40" />
      </CardHeader>
      <CardContent>
        <Skeleton className="h-[280px] w-full" />
      </CardContent>
    </Card>
  );
}

function MembershipTierChart({
  data,
  loading,
}: {
  data: MembershipTierDataPoint[];
  loading: boolean;
}) {
  if (loading) return <MembershipTierSkeleton />;

  const maxCount = Math.max(1, ...data.map(({ count }) => count));

  return (
    <Card className="lg:col-span-1">
      <CardHeader>
        <CardTitle className="text-base">Membership snapshot</CardTitle>
      </CardHeader>
      <CardContent className="px-3">
        <ResponsiveContainer width="100%" height={280}>
          <BarChart
            data={data}
            layout="vertical"
            margin={{ top: 4, right: 40, bottom: 4, left: 0 }}
          >
            <CartesianGrid horizontal={false} />
            <XAxis
              type="number"
              allowDecimals={false}
              domain={[0, maxCount]}
              tickLine={false}
              axisLine={false}
            />
            <YAxis
              type="category"
              dataKey="label"
              width={120}
              tickLine={false}
              axisLine={false}
              tick={{ fontSize: 12 }}
              reversed
            />
            <Tooltip formatter={(value) => [Number(value).toLocaleString(), "Members"]} />
            <Bar dataKey="count" fill="#15803d" radius={[0, 4, 4, 0]} maxBarSize={28}>
              <LabelList dataKey="count" position="right" />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </CardContent>
    </Card>
  );
}

function RecentActivityCard({
  items,
  loading,
  error,
}: {
  items: OverviewActivityItem[];
  loading: boolean;
  error?: string;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base">Recent activity</CardTitle>
        <Link
          to="/admin"
          search={{ tab: "audit" }}
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          See all <ArrowRight className="h-3 w-3" />
        </Link>
      </CardHeader>
      <CardContent className="h-[304px] overflow-hidden">
        {loading ? (
          <div>
            {Array.from({ length: 6 }, (_, index) => (
              <div
                key={index}
                className="flex items-center justify-between gap-3 border-b py-1.5 last:border-0"
              >
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3 w-2/3" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
                <Skeleton className="h-3 w-16" />
              </div>
            ))}
          </div>
        ) : error ? (
          <p role="alert" className="break-words text-xs text-destructive" title={error}>
            Could not load recent activity: {error}
          </p>
        ) : items.length ? (
          <div>
            {items.slice(0, 6).map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-3 border-b py-1.5 last:border-0"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs leading-4">
                    <span className="font-medium">{item.actor}</span>{" "}
                    <span className="capitalize">{item.action}</span>
                  </p>
                  <p className="truncate text-[11px] leading-4 text-muted-foreground">
                    {item.target}
                  </p>
                </div>
                <time
                  dateTime={item.createdAt}
                  className="shrink-0 whitespace-nowrap text-right text-[10px] text-muted-foreground"
                >
                  {formatDistanceToNow(new Date(item.createdAt), { addSuffix: true })}
                </time>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No recent activity yet.</p>
        )}
      </CardContent>
    </Card>
  );
}

function RevenueChart({
  data,
  compare,
  formatRevenue,
}: {
  data: ChartPoint[];
  compare: boolean;
  formatRevenue: (amountKobo: number) => string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Revenue over time</CardTitle>
      </CardHeader>
      <CardContent>
        <ResponsiveContainer width="100%" height={260}>
          <AreaChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 4 }}>
            <CartesianGrid vertical={false} strokeDasharray="3 3" />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              minTickGap={24}
              tick={{ fontSize: 12 }}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={64}
              tickFormatter={formatRevenueAxis}
              tick={{ fontSize: 12 }}
            />
            <Tooltip content={<OverviewTooltip metric="revenue" formatRevenue={formatRevenue} />} />
            {compare && (
              <Line
                type="monotone"
                dataKey="previousValue"
                name="Previous period"
                stroke="#94a3b8"
                strokeDasharray="5 5"
                strokeWidth={2}
                dot={false}
                activeDot={false}
                connectNulls
              />
            )}
            <Area
              type="monotone"
              dataKey="currentValue"
              name="Selected period"
              stroke="#15803d"
              fill="#15803d"
              fillOpacity={0.16}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4 }}
              connectNulls
            />
          </AreaChart>
        </ResponsiveContainer>
      </CardContent>
    </Card>
  );
}

function SignupsChart({
  data,
  compare,
  formatRevenue,
}: {
  data: ChartPoint[];
  compare: boolean;
  formatRevenue: (amountKobo: number) => string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Signups over time</CardTitle>
      </CardHeader>
      <CardContent>
        <ResponsiveContainer width="100%" height={260}>
          <BarChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 4 }}>
            <CartesianGrid vertical={false} strokeDasharray="3 3" />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              minTickGap={24}
              tick={{ fontSize: 12 }}
            />
            <YAxis
              allowDecimals={false}
              tickLine={false}
              axisLine={false}
              width={48}
              tickFormatter={formatSignupAxis}
              tick={{ fontSize: 12 }}
            />
            <Tooltip content={<OverviewTooltip metric="signups" formatRevenue={formatRevenue} />} />
            {compare && (
              <Line
                type="monotone"
                dataKey="previousValue"
                name="Previous period"
                stroke="#94a3b8"
                strokeDasharray="5 5"
                strokeWidth={2}
                dot={false}
                activeDot={false}
                connectNulls
              />
            )}
            <Bar
              dataKey="currentValue"
              name="Selected period"
              fill="#15803d"
              radius={[3, 3, 0, 0]}
              maxBarSize={28}
            />
          </BarChart>
        </ResponsiveContainer>
      </CardContent>
    </Card>
  );
}

export function OverviewCharts({
  revenueSeries,
  signupSeries,
  membershipTiers,
  membershipLoading,
  recentActivity,
  recentActivityLoading,
  recentActivityError,
  granularity,
  compare,
  loading,
  error,
  formatRevenue,
}: {
  revenueSeries: OverviewSeriesBucket[] | undefined;
  signupSeries: OverviewSeriesBucket[] | undefined;
  membershipTiers: MembershipTierDataPoint[];
  membershipLoading: boolean;
  recentActivity: OverviewActivityItem[];
  recentActivityLoading: boolean;
  recentActivityError?: string;
  granularity: OverviewGranularity;
  compare: boolean;
  loading: boolean;
  error?: string;
  formatRevenue: (amountKobo: number) => string;
}) {
  if (loading) {
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <ChartSkeleton />
        <ChartSkeleton />
        <MembershipTierSkeleton />
        <RecentActivityCard items={[]} loading error={undefined} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <ChartError title="Revenue over time" message="Chart data is unavailable." />
        <ChartError title="Signups over time" message="Chart data is unavailable." />
        <MembershipTierChart data={membershipTiers} loading={membershipLoading} />
        <RecentActivityCard
          items={recentActivity}
          loading={recentActivityLoading}
          error={recentActivityError}
        />
      </div>
    );
  }

  const revenueData = createChartPoints(revenueSeries ?? [], granularity);
  const signupData = createChartPoints(signupSeries ?? [], granularity);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <RevenueChart data={revenueData} compare={compare} formatRevenue={formatRevenue} />
      <SignupsChart data={signupData} compare={compare} formatRevenue={formatRevenue} />
      <MembershipTierChart data={membershipTiers} loading={membershipLoading} />
      <RecentActivityCard
        items={recentActivity}
        loading={recentActivityLoading}
        error={recentActivityError}
      />
    </div>
  );
}
