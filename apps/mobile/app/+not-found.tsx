import { router } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { DayframeBrand } from "@/components/brand";
import { useMobileTheme } from "@/lib/mobileTheme";

export default function MissingPage() {
  const { theme } = useMobileTheme();
  return (
    <View style={{ flex: 1, justifyContent: "center", padding: 28, gap: 20, backgroundColor: theme.background }}>
      <DayframeBrand layout="horizontal" size="md" tone={theme.mode === "dark" ? "light" : "dark"} />
      <Text accessibilityRole="header" style={{ fontSize: 32, fontWeight: "700", color: theme.textPrimary }}>
        Page not found
      </Text>
      <Text style={{ fontSize: 17, color: theme.textSecondary }}>
        This link may be out of date. Check the address or head back to tocblocs.
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => router.replace("/")}
        style={{
          backgroundColor: theme.accent,
          minHeight: 52,
          borderRadius: 26,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ fontWeight: "700", color: theme.onAccent }}>Back to tocblocs</Text>
      </Pressable>
    </View>
  );
}
