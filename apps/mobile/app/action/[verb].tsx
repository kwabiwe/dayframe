import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { DayframeBrand } from "@/components/brand";
import { enqueueShortcutAction } from "@/lib/deepLinks";
import { useMobileTheme } from "@/lib/mobileTheme";

type LocalParams = Record<string, string | string[]>;

export default function ShortcutActionRoute() {
  const { theme } = useMobileTheme();
  const params = useLocalSearchParams<LocalParams>();
  const serializedParams = JSON.stringify(params);

  useEffect(() => {
    let active = true;

    async function run() {
      const current = JSON.parse(serializedParams) as LocalParams;
      const verb = firstString(current.verb);
      const query = Object.fromEntries(
        Object.entries(current).filter(([key]) => key !== "verb")
      );

      let saved = true;
      try {
        if (verb) {
          await enqueueShortcutAction(`action/${verb}`, query, {
            route: `action/${verb}`,
            query
          });
        }
      } catch {
        saved = false;
      }

      // Always on to the app (or its sign-in): this screen has no way out of its own.
      if (!active) return;
      router.replace("/");
      if (!saved) {
        Alert.alert(
          "Block not started",
          "tocblocs could not save this Shortcut on your iPhone. Sign in if you need to, then run it again."
        );
      }
    }

    void run();

    return () => {
      active = false;
    };
  }, [serializedParams]);

  return (
    <View style={[styles.container, { backgroundColor: theme.background }]}>
      <DayframeBrand
        layout="horizontal"
        size="lg"
        tone={theme.mode === "dark" ? "light" : "dark"}
      />
      <Text style={[styles.caption, { color: theme.textSecondary }]}>Opening tocblocs…</Text>
    </View>
  );
}

function firstString(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
    padding: 24
  },
  caption: {
    fontFamily: "System",
    fontSize: 14
  }
});
