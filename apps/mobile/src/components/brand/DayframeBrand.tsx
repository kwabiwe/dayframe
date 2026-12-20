import { PRODUCT_NAME } from "@dayframe/shared";
import { StyleSheet, View } from "react-native";
import Svg, {
  Defs,
  G,
  LinearGradient,
  Path,
  Rect,
  Stop
} from "react-native-svg";

type BrandAccessibilityProps = {
  decorative?: boolean;
  accessibilityLabel?: string;
};

export type BrandMarkProps = BrandAccessibilityProps & {
  /** The canvas size the blocks are drawn at. */
  size?: number;
  /**
   * Crop to the blocks (`logos/dayframe-colour-mark.svg`): the canvas has more space below and right
   * of them, so a full-canvas mark sits about 1 pt high and left beside the wordmark. The blocks keep
   * their size; the view shrinks to them.
   */
  trimmed?: boolean;
};

/** The blocks' bounds on the 1024 canvas (170,145 → 825,830). */
const MARK_TRIM = { x: 170, y: 145, width: 655, height: 685, right: 1024 - 825, bottom: 1024 - 830 } as const;

export type BrandWordmarkProps = BrandAccessibilityProps & {
  width?: number;
  tone: "light" | "dark";
};

export type DayframeBrandProps = BrandAccessibilityProps & {
  layout?: "horizontal" | "compact" | "symbol";
  tone: "light" | "dark";
  size?: "sm" | "md" | "lg";
};

const BRAND_SIZES = {
  sm: { gap: 8, mark: 28, wordmark: 96 },
  md: { gap: 9, mark: 36, wordmark: 111 },
  lg: { gap: 12, mark: 48, wordmark: 154 }
} as const;

/** Exact React Native rendering of `logos/dayframe-colour-logo-transparent.svg`. */
export function BrandMark({
  accessibilityLabel = PRODUCT_NAME,
  decorative = false,
  size = 36,
  trimmed = false
}: BrandMarkProps) {
  return (
    <Svg
      accessibilityLabel={decorative ? undefined : accessibilityLabel}
      accessible={!decorative}
      height={trimmed ? (size * MARK_TRIM.height) / 1024 : size}
      viewBox={trimmed ? "170 145 655 685" : "0 0 1024 1024"}
      width={trimmed ? (size * MARK_TRIM.width) / 1024 : size}
    >
      <Defs>
        <LinearGradient id="dayframe-grey" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#DDE0E8" />
          <Stop offset="1" stopColor="#BFC3CF" />
        </LinearGradient>
        <LinearGradient id="dayframe-purple" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#7B3DFF" />
          <Stop offset="1" stopColor="#8B20F8" />
        </LinearGradient>
        <LinearGradient id="dayframe-green" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#00CFA8" />
          <Stop offset="1" stopColor="#18E6BD" />
        </LinearGradient>
        <LinearGradient id="dayframe-coral" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#FF6249" />
          <Stop offset="1" stopColor="#FF4B33" />
        </LinearGradient>
        <LinearGradient id="dayframe-amber" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#FFB400" />
          <Stop offset="1" stopColor="#FFC62A" />
        </LinearGradient>
        <LinearGradient id="dayframe-blue" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#2388F5" />
          <Stop offset="1" stopColor="#3D96F6" />
        </LinearGradient>
      </Defs>
      <Rect x={170} y={145} width={195} height={285} rx={30} fill="url(#dayframe-grey)" />
      <Rect x={170} y={465} width={195} height={365} rx={30} fill="url(#dayframe-purple)" />
      <Rect x={400} y={145} width={195} height={685} rx={30} fill="url(#dayframe-green)" />
      <Rect x={630} y={145} width={195} height={285} rx={30} fill="url(#dayframe-coral)" />
      <Rect x={630} y={455} width={195} height={130} rx={30} fill="url(#dayframe-amber)" />
      <Rect x={630} y={615} width={195} height={215} rx={30} fill="url(#dayframe-blue)" />
    </Svg>
  );
}

/** Exact path geometry from `logos/dayframe-wordmark-outlined.svg`; only fill changes by tone. */
export function BrandWordmark({
  accessibilityLabel = PRODUCT_NAME,
  decorative = false,
  tone,
  width = 118
}: BrandWordmarkProps) {
  const fill = tone === "light" ? "#F7F8FB" : "#111827";

  return (
    <Svg
      accessibilityLabel={decorative ? undefined : accessibilityLabel}
      accessible={!decorative}
      height={(width * 250) / 1070}
      preserveAspectRatio="xMidYMid meet"
      viewBox="0 0 10700 2500"
      width={width}
    >
      <G fill={fill} fillRule="nonzero">
        <Path d="M0.0 600.0H240.0V200.0H560.0V600.0H1000.0V920.0H560.0V1460.0Q560.0 1551.5 584.06 1606.44Q601.51 1646.29 633.98 1666.31Q674.82 1691.5 747.26 1695.92Q837.71 1701.45 966.12 1673.63L1033.88 1986.37Q862.29 2023.55 727.74 2015.33Q575.18 2006.0 466.02 1938.69Q348.49 1866.21 290.94 1734.81Q240.0 1618.5 240.0 1460.0V920.0H0.0Z" transform="translate(0 200)"/>
        <Path d="M1418.0 1300.0Q1418.0 1445.97 1361.51 1579.53Q1307.0 1708.41 1207.7 1807.7Q1108.41 1907.0 979.53 1961.51Q845.97 2018.0 700.0 2018.0Q554.03 2018.0 420.47 1961.51Q291.59 1907.0 192.3 1807.7Q93.0 1708.41 38.49 1579.53Q-18.0 1445.97 -18.0 1300.0Q-18.0 1154.03 38.49 1020.47Q93.0 891.59 192.3 792.3Q291.59 693.0 420.47 638.49Q554.03 582.0 700.0 582.0Q845.97 582.0 979.53 638.49Q1108.41 693.0 1207.7 792.3Q1307.0 891.59 1361.51 1020.47Q1418.0 1154.03 1418.0 1300.0ZM1098.0 1300.0Q1098.0 1218.92 1066.79 1145.13Q1036.59 1073.73 981.43 1018.57Q926.27 963.41 854.87 933.21Q781.08 902.0 700.0 902.0Q618.92 902.0 545.13 933.21Q473.73 963.41 418.57 1018.57Q363.41 1073.73 333.21 1145.13Q302.0 1218.92 302.0 1300.0Q302.0 1381.08 333.21 1454.87Q363.41 1526.27 418.57 1581.43Q473.73 1636.59 545.13 1666.79Q618.92 1698.0 700.0 1698.0Q781.08 1698.0 854.87 1666.79Q926.27 1636.59 981.43 1581.43Q1036.59 1526.27 1066.79 1454.87Q1098.0 1381.08 1098.0 1300.0Z" transform="translate(1100 200)"/>
        <Path d="M1022.29 1101.45Q989.13 1045.4 939.88 1003.37Q891.78 962.32 833.0 938.52Q774.23 914.71 711.13 910.72Q646.5 906.64 583.69 923.83Q520.87 941.01 467.33 977.43Q415.05 1012.99 376.58 1063.4Q338.1 1113.81 317.6 1173.62Q296.61 1234.87 296.61 1300.0Q296.61 1365.13 317.6 1426.38Q338.1 1486.19 376.58 1536.6Q415.05 1587.01 467.33 1622.57Q520.87 1658.99 583.69 1676.17Q646.5 1693.36 711.13 1689.28Q774.23 1685.29 833.0 1661.48Q891.78 1637.68 939.88 1596.63Q989.13 1554.6 1022.29 1498.55L1297.71 1661.45Q1237.41 1763.4 1147.6 1840.05Q1060.02 1914.79 953.12 1958.08Q846.23 2001.37 731.32 2008.64Q613.48 2016.09 499.24 1984.83Q384.99 1953.57 287.36 1887.17Q192.16 1822.42 122.19 1730.74Q52.22 1639.05 14.89 1530.14Q-23.39 1418.44 -23.39 1300.0Q-23.39 1181.56 14.89 1069.86Q52.22 960.95 122.19 869.26Q192.16 777.58 287.36 712.83Q384.99 646.43 499.24 615.17Q613.48 583.91 731.32 591.36Q846.23 598.63 953.12 641.92Q1060.02 685.21 1147.6 759.95Q1237.41 836.6 1297.71 938.55Z" transform="translate(2650 200)"/>
        <Path d="M1418.0 1300.0Q1418.0 1445.97 1361.51 1579.53Q1307.0 1708.41 1207.7 1807.7Q1108.41 1907.0 979.53 1961.51Q845.97 2018.0 700.0 2018.0Q554.03 2018.0 420.47 1961.51Q356.6 1934.5 300.0 1896.48V2000.0H-20.0V0.0H300.0V703.52Q356.6 665.5 420.47 638.49Q554.03 582.0 700.0 582.0Q845.97 582.0 979.53 638.49Q1108.41 693.0 1207.7 792.3Q1307.0 891.59 1361.51 1020.47Q1418.0 1154.03 1418.0 1300.0ZM1098.0 1300.0Q1098.0 1218.92 1066.79 1145.13Q1036.59 1073.73 981.43 1018.57Q926.27 963.41 854.87 933.21Q781.08 902.0 700.0 902.0Q618.92 902.0 545.13 933.21Q473.73 963.41 418.57 1018.57Q363.41 1073.73 333.21 1145.13Q302.0 1218.92 302.0 1300.0Q302.0 1381.08 333.21 1454.87Q363.41 1526.27 418.57 1581.43Q473.73 1636.59 545.13 1666.79Q618.92 1698.0 700.0 1698.0Q781.08 1698.0 854.87 1666.79Q926.27 1636.59 981.43 1581.43Q1036.59 1526.27 1066.79 1454.87Q1098.0 1381.08 1098.0 1300.0Z" transform="translate(4200 200)"/>
        <Path d="M360.0 0.0V2000.0H40.0V0.0H360.0Z" transform="translate(5800 200)"/>
        <Path d="M1418.0 1300.0Q1418.0 1445.97 1361.51 1579.53Q1307.0 1708.41 1207.7 1807.7Q1108.41 1907.0 979.53 1961.51Q845.97 2018.0 700.0 2018.0Q554.03 2018.0 420.47 1961.51Q291.59 1907.0 192.3 1807.7Q93.0 1708.41 38.49 1579.53Q-18.0 1445.97 -18.0 1300.0Q-18.0 1154.03 38.49 1020.47Q93.0 891.59 192.3 792.3Q291.59 693.0 420.47 638.49Q554.03 582.0 700.0 582.0Q845.97 582.0 979.53 638.49Q1108.41 693.0 1207.7 792.3Q1307.0 891.59 1361.51 1020.47Q1418.0 1154.03 1418.0 1300.0ZM1098.0 1300.0Q1098.0 1218.92 1066.79 1145.13Q1036.59 1073.73 981.43 1018.57Q926.27 963.41 854.87 933.21Q781.08 902.0 700.0 902.0Q618.92 902.0 545.13 933.21Q473.73 963.41 418.57 1018.57Q363.41 1073.73 333.21 1145.13Q302.0 1218.92 302.0 1300.0Q302.0 1381.08 333.21 1454.87Q363.41 1526.27 418.57 1581.43Q473.73 1636.59 545.13 1666.79Q618.92 1698.0 700.0 1698.0Q781.08 1698.0 854.87 1666.79Q926.27 1636.59 981.43 1581.43Q1036.59 1526.27 1066.79 1454.87Q1098.0 1381.08 1098.0 1300.0Z" transform="translate(6400 200)"/>
        <Path d="M1022.29 1101.45Q989.13 1045.4 939.88 1003.37Q891.78 962.32 833.0 938.52Q774.23 914.71 711.13 910.72Q646.5 906.64 583.69 923.83Q520.87 941.01 467.33 977.43Q415.05 1012.99 376.58 1063.4Q338.1 1113.81 317.6 1173.62Q296.61 1234.87 296.61 1300.0Q296.61 1365.13 317.6 1426.38Q338.1 1486.19 376.58 1536.6Q415.05 1587.01 467.33 1622.57Q520.87 1658.99 583.69 1676.17Q646.5 1693.36 711.13 1689.28Q774.23 1685.29 833.0 1661.48Q891.78 1637.68 939.88 1596.63Q989.13 1554.6 1022.29 1498.55L1297.71 1661.45Q1237.41 1763.4 1147.6 1840.05Q1060.02 1914.79 953.12 1958.08Q846.23 2001.37 731.32 2008.64Q613.48 2016.09 499.24 1984.83Q384.99 1953.57 287.36 1887.17Q192.16 1822.42 122.19 1730.74Q52.22 1639.05 14.89 1530.14Q-23.39 1418.44 -23.39 1300.0Q-23.39 1181.56 14.89 1069.86Q52.22 960.95 122.19 869.26Q192.16 777.58 287.36 712.83Q384.99 646.43 499.24 615.17Q613.48 583.91 731.32 591.36Q846.23 598.63 953.12 641.92Q1060.02 685.21 1147.6 759.95Q1237.41 836.6 1297.71 938.55Z" transform="translate(7950 200)"/>
        <Path d="M1058.41 1054.52Q1036.81 1013.48 996.97 980.16Q955.67 945.63 897.65 921.36Q838.95 896.82 769.79 885.47Q701.51 874.26 632.1 877.34Q564.54 880.35 506.01 896.41Q451.33 911.41 413.6 935.25Q383.21 954.46 369.85 975.51Q360.0 991.03 360.0 1010.0Q360.0 1015.76 361.01 1018.47Q361.66 1020.22 363.96 1022.9Q378.05 1039.35 418.79 1057.25Q467.22 1078.53 549.7 1097.98Q603.98 1110.77 724.23 1133.02Q854.05 1157.03 917.04 1171.95Q1030.08 1198.72 1106.83 1232.79Q1216.22 1281.34 1278.66 1355.16Q1318.19 1401.9 1338.78 1457.86Q1360.0 1515.52 1360.0 1580.0Q1360.0 1700.68 1294.91 1799.12Q1238.08 1885.05 1138.24 1942.51Q1053.89 1991.05 945.05 2015.51Q845.7 2037.84 735.41 2038.12Q627.25 2038.4 521.48 2017.47Q411.1 1995.63 316.19 1953.15Q211.02 1906.07 134.52 1837.81Q45.9 1758.72 2.84 1657.79L297.16 1532.21Q312.22 1567.49 347.58 1599.05Q387.05 1634.27 446.93 1661.07Q508.77 1688.75 583.6 1703.56Q658.19 1718.32 734.59 1718.13Q809.77 1717.93 874.87 1703.3Q936.36 1689.48 978.63 1665.15Q1012.9 1645.43 1027.98 1622.62Q1040.0 1604.45 1040.0 1580.0Q1040.0 1572.53 1038.47 1568.37Q1037.39 1565.42 1034.34 1561.81Q1019.3 1544.04 977.01 1525.27Q927.42 1503.26 843.29 1483.33Q788.03 1470.25 666.03 1447.68Q538.12 1424.02 476.27 1409.44Q365.3 1383.28 290.06 1350.22Q182.49 1302.95 120.92 1231.06Q81.66 1185.22 61.16 1130.24Q40.0 1073.46 40.0 1010.0Q40.0 898.04 99.68 804.02Q151.53 722.33 242.65 664.75Q320.67 615.44 421.33 587.81Q514.47 562.25 617.9 557.66Q720.52 553.1 821.62 569.69Q927.8 587.12 1021.1 626.14Q1123.8 669.08 1202.25 734.68Q1290.56 808.52 1341.59 905.48Z" transform="translate(9350 200)"/>
      </G>
    </Svg>
  );
}

export function DayframeBrand({
  accessibilityLabel = PRODUCT_NAME,
  decorative = false,
  layout = "horizontal",
  size = "md",
  tone
}: DayframeBrandProps) {
  const metrics = BRAND_SIZES[size];

  if (layout === "symbol") {
    return (
      <BrandMark
        accessibilityLabel={accessibilityLabel}
        decorative={decorative}
        size={metrics.mark}
      />
    );
  }

  return (
    <View
      accessibilityLabel={decorative ? undefined : accessibilityLabel}
      accessibilityRole={decorative ? undefined : "image"}
      accessible={!decorative}
      importantForAccessibility={decorative ? "no-hide-descendants" : "auto"}
      style={[
        brandStyles.lockup,
        {
          flexDirection: layout === "compact" ? "column" : "row",
          // The cropped mark: the gap gains the canvas margin it dropped, so the wordmark keeps its
          // distance from the blocks.
          gap: metrics.gap + (metrics.mark * (layout === "compact" ? MARK_TRIM.bottom : MARK_TRIM.right)) / 1024
        }
      ]}
    >
      {/* The canvas's left margin and an even share of its height stay around the cropped mark (its
          top margin when stacked), so the blocks keep their place and the lockup its size. */}
      <View
        style={layout === "compact"
          ? { marginTop: (metrics.mark * MARK_TRIM.y) / 1024 }
          : { marginLeft: (metrics.mark * MARK_TRIM.x) / 1024, marginVertical: (metrics.mark * (1024 - MARK_TRIM.height)) / 2048 }}
      >
        <BrandMark decorative size={metrics.mark} trimmed />
      </View>
      <BrandWordmark
        decorative
        tone={tone}
        width={metrics.wordmark}
      />
    </View>
  );
}

const brandStyles = StyleSheet.create({
  lockup: {
    alignItems: "center",
    flexShrink: 1
  }
});
