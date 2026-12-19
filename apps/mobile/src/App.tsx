import React, { useEffect } from 'react';
import { View, ActivityIndicator, StyleSheet, TouchableOpacity, Text } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { DashboardScreen } from './screens/DashboardScreen';
import { PaymentScreen } from './screens/PaymentScreen';
import { DocumentsScreen } from './screens/DocumentsScreen';
import { CarePlansScreen } from './screens/CarePlansScreen';
import { ImmunizationsScreen } from './screens/ImmunizationsScreen';
import { LoginScreen } from './screens/LoginScreen';
import { MFAScreen } from './screens/MFAScreen';
import { NotificationService } from './services/notification.service';
import { useAuthStore } from './stores/authStore';

const Stack = createNativeStackNavigator();
const Tab = createBottomTabNavigator();

function AuthStack() {
  const mfaRequired = useAuthStore((s) => s.mfaRequired);
  return (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      {mfaRequired ? (
        <Stack.Screen name="MFA" component={MFAScreen} />
      ) : (
        <Stack.Screen name="Login" component={LoginScreen} />
      )}
    </Stack.Navigator>
  );
}

function DashboardStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen
        name="Dashboard"
        component={DashboardScreen}
        options={{ title: 'Health Dashboard' }}
      />
    </Stack.Navigator>
  );
}

function PaymentStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen
        name="Payments"
        component={PaymentScreen}
        options={{ title: 'Payments & Invoices' }}
      />
    </Stack.Navigator>
  );
}

function DocumentsStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="Documents" component={DocumentsScreen} options={{ title: 'Documents' }} />
    </Stack.Navigator>
  );
}

function CarePlansStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen
        name="CarePlans"
        component={CarePlansScreen}
        options={{ title: 'Care Plans' }}
      />
    </Stack.Navigator>
  );
}

function ImmunizationsStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen
        name="Immunizations"
        component={ImmunizationsScreen}
        options={{ title: 'Immunizations' }}
      />
    </Stack.Navigator>
  );
}

function AppTabs() {
  const logout = useAuthStore((s) => s.logout);
  return (
    <Tab.Navigator
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: '#007AFF',
      }}
    >
      <Tab.Screen
        name="DashboardStack"
        component={DashboardStack}
        options={{ title: 'Dashboard', tabBarLabel: 'Dashboard' }}
      />
      <Tab.Screen
        name="PaymentStack"
        component={PaymentStack}
        options={{ title: 'Payments', tabBarLabel: 'Payments' }}
      />
      <Tab.Screen
        name="DocumentsStack"
        component={DocumentsStack}
        options={{ title: 'Documents', tabBarLabel: 'Documents' }}
      />
      <Tab.Screen
        name="CarePlansStack"
        component={CarePlansStack}
        options={{ title: 'Care Plans', tabBarLabel: 'Care Plans' }}
      />
      <Tab.Screen
        name="ImmunizationsStack"
        component={ImmunizationsStack}
        options={{ title: 'Immunizations', tabBarLabel: 'Immunizations' }}
      />
      <Tab.Screen
        name="Logout"
        component={View as any}
        options={{
          tabBarLabel: 'Logout',
          tabBarButton: (props) => (
            <TouchableOpacity {...props} onPress={logout} style={styles.logoutTab}>
              <Text style={styles.logoutText}>Logout</Text>
            </TouchableOpacity>
          ),
        }}
      />
    </Tab.Navigator>
  );
}

export default function App() {
  const { isAuthenticated, hydrated, hydrate } = useAuthStore();

  useEffect(() => {
    hydrate();
    NotificationService.registerForPushNotifications();
    NotificationService.useNotificationListener();
  }, []);

  if (!hydrated) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator size="large" color="#007AFF" />
      </View>
    );
  }

  return <NavigationContainer>{isAuthenticated ? <AppTabs /> : <AuthStack />}</NavigationContainer>;
}

const styles = StyleSheet.create({
  loading: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#fff' },
  logoutTab: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  logoutText: { color: '#ef4444', fontSize: 12, fontWeight: '600' },
});
