import { useState } from 'react';
import { needsModel, type ManualProduct, type Product } from '@impact-scan/shared';

export function ProductForm({
  product,
  suggestion,
  save,
  online,
}: {
  product?: Product;
  suggestion?: { productName: string | null; brandText: string | null } | null;
  save: (value: ManualProduct) => Promise<void>;
  online: boolean;
}) {
  const [name, setName] = useState(product && needsModel(product) ? '' : (product?.name ?? ''));
  const [brand, setBrand] = useState(product?.brandText ?? '');
  const [type, setType] = useState<ManualProduct['productType']>(product?.productType ?? 'product');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        try {
          await save({ name: name.trim(), brandText: brand.trim() || null, productType: type });
          setMessage('Produkt gespeichert.');
        } catch (error) {
          setMessage(error instanceof Error ? error.message : 'Speichern fehlgeschlagen.');
        } finally {
          setSaving(false);
        }
      }}
    >
      {suggestion && (suggestion.productName || suggestion.brandText) && (
        <button
          type="button"
          className="btn"
          onClick={() => {
            setName(suggestion.productName ?? name);
            setBrand(suggestion.brandText ?? brand);
          }}
        >
          Vorschlag bearbeiten ·{' '}
          {[suggestion.productName, suggestion.brandText].filter(Boolean).join(' · ')}
        </button>
      )}
      <label className="field-label">
        Produktart
        <select
          className="text-input"
          value={type}
          onChange={(e) => setType(e.target.value as ManualProduct['productType'])}
        >
          <option value="product">Sonstiges</option>
          <option value="book">Buch</option>
          <option value="electronics">Elektronik</option>
          <option value="beauty">Kosmetik</option>
          <option value="petfood">Tiernahrung</option>
          <option value="food">Lebensmittel</option>
        </select>
      </label>
      <label className="field-label">
        {type === 'book' ? 'Titel' : 'Name und Modell'}
        <input
          className="text-input"
          required
          maxLength={200}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="field-label">
        {type === 'book' ? 'Verlag' : 'Marke'}
        <input
          className="text-input"
          maxLength={200}
          value={brand}
          onChange={(e) => setBrand(e.target.value)}
        />
      </label>
      <button className="btn btn--primary" disabled={!online || saving || !name.trim()}>
        Produkt speichern
      </button>
      <p role="status">{online ? message : 'Zum Speichern ist eine Verbindung erforderlich.'}</p>
    </form>
  );
}
