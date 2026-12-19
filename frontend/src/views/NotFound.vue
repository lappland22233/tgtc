<template>
  <ErrorStatePage :status="404" @home="goHome" @back="goBack" />
</template>

<script setup lang="ts">
import { useRouter } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import ErrorStatePage from '../components/ErrorStatePage.vue';

const router = useRouter();
const auth = useAuthStore();

function goHome() {
  router.replace(auth.user ? '/files' : '/login');
}

function goBack() {
  if (window.history.length > 1) router.back();
  else goHome();
}
</script>
