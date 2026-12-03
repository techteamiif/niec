import { parseISO, subSeconds } from "date-fns";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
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
  granularity,
  compare,
  loading,
  error,
  formatRevenue,
}: {
  revenueSeries: OverviewSeriesBucket[] | undefined;
  signupSeries: OverviewSeriesBucket[] | undefined;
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
      </div>
    );
  }

  if (error) {
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <ChartError title="Revenue over time" message="Chart data is unavailable." />
        <ChartError title="Signups over time" message="Chart data is unavailable." />
      </div>
    );
  }

  const revenueData = createChartPoints(revenueSeries ?? [], granularity);
  const signupData = createChartPoints(signupSeries ?? [], granularity);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <RevenueChart data={revenueData} compare={compare} formatRevenue={formatRevenue} />
      <SignupsChart data={signupData} compare={compare} formatRevenue={formatRevenue} />
    </div>
  );
}
