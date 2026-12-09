/**
 * Generated panel: com.example.modula-panel (scratchpad).
 *
 * Forge codegen output — do not hand-edit. The panel is a pure
 * function of the draft + template pin v6:09eafbc14f7fda8143e6e38eca01ba3a16f76b24.
 */
import React, {useCallback, useEffect, useMemo, useState} from 'react'
import {FlatList, Pressable, StyleSheet, Text, TextInput, View} from 'react-native'

type PanelRecord = {id: string; title: string; [key: string]: unknown}

type PanelProps = {
  records: PanelRecord[]
  loading: boolean
  error: string | null
  onOpenRecord?: (recordId: string) => void
}

export default function ModulaPanelPanel({records, loading, error, invokeFunction, onOpenRecord}: PanelProps) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const save = useCallback(async () => {
    if (!draft.trim()) return
    setSaving(true)
    setSaveError(null)
    try {
      setDraft('')
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save')
    } finally {
      setSaving(false)
    }
  }, [draft])
  if (loading) return <Text style={styles.text}>Loading…</Text>
  if (error) return <Text style={styles.text}>{error}</Text>
  return (
    <View style={styles.container}>
      <Text style={styles.heading}>Quick Notes</Text>
      <TextInput style={styles.input} placeholder="New note" value={draft} onChangeText={setDraft} multiline />
      <Text style={styles.label}>title</Text>
      <TextInput style={styles.input} placeholder={"title"} keyboardType={"default"} />
      <Text style={styles.label}>body</Text>
      <TextInput style={styles.input} placeholder={"body"} keyboardType={"default"} />
      <Pressable style={styles.button} onPress={save} disabled={saving || !draft.trim()}>
        <Text style={styles.buttonText}>{saving ? 'Saving…' : 'Save'}</Text>
      </Pressable>
      {saveError ? <Text style={styles.error}>{saveError}</Text> : null}
      <FlatList data={records} keyExtractor={(item) => item.id} renderItem={({item}) => (
        <Pressable onPress={() => onOpenRecord?.(item.id)}><Text style={styles.text}>{String(item.title ?? item.id)}</Text></Pressable>
      )} />
    </View>
  )
}

const styles = StyleSheet.create({
  container: {flex: 1, padding: 16, gap: 12},
  row: {flexDirection: 'row', gap: 8},
  heading: {fontSize: 18, fontWeight: '700'},
  text: {fontSize: 15},
  label: {fontSize: 13, fontWeight: '600'},
  input: {borderWidth: 1, borderColor: '#c8c8c8', borderRadius: 8, padding: 10, fontSize: 15},
  button: {backgroundColor: '#111', borderRadius: 8, padding: 12, alignItems: 'center'},
  buttonText: {color: '#fff', fontWeight: '700'},
  error: {color: '#b00020', fontSize: 13},
})
