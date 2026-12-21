import Svg, { Path } from "react-native-svg";
export function ProviderMark({
  provider,
  color,
}: {
  provider: "apple" | "google";
  color: string;
}) {
  const marks = {
    apple: (
      <Svg width="20" height="21" viewBox="0 0 24 24" fill={color}>
        <Path d="M17.5 12.8c0-2 1.1-3.7 2.8-4.7-1-1.4-2.6-2.3-4.4-2.3-1.8-.2-3.5 1-4.4 1-.9 0-2.2-1-3.8-.9C4.3 6 2.2 9.2 2.4 13c.2 3.7 3.6 10 6.1 9.9 1.4-.1 1.8-.9 3.8-.9s2.3.9 3.9.8c2-.1 4.1-3.5 4.9-6-2-.8-3.6-2-3.6-4zM16.4.5c-2.7.3-5.1 2.7-4.8 5.3 2.6.1 4.9-2.5 4.8-5.3z" />
      </Svg>
    ),
    google: (
      <Svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        strokeWidth="4.2"
      >
        <Path stroke="#4285f4" d="M12 12h9a9 9 0 0 1-3.3 7.2" />
        <Path stroke="#34a853" d="M18 19a9 9 0 0 1-14-3" />
        <Path stroke="#fbbc05" d="M4 16a9 9 0 0 1 0-8" />
        <Path stroke="#ea4335" d="M4 8a9 9 0 0 1 14-3" />
      </Svg>
    ),
  };
  return marks[provider];
}
